/**
 * The sessions a device lists. Each agent process tracks its own main session ({@link SessionTracker}):
 * its state from run events, a status line, and a summary a small model writes when a run settles. The
 * hub collects them from every process, as it does questions.
 *
 * A session that ends is kept on disk ({@link SessionStore}) for 30 days with its last summary and turns,
 * so Home › Earlier can show it after its window closed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Hex } from "./crypto";
import type { AgentKind, SessionState, TurnsResponse, WireSession, WireTurn } from "./protocol";
import { withLock } from "./state";
import { activityOf, buildDigest, cleanSummary, fallbackSummary, SUMMARY_INSTRUCTIONS, type TranscriptEntry, type Turn, turnsOf, turnsPage } from "./transcript";

/** Ended sessions stay listed this long after their last activity. */
export const ENDED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Summary calls per computer per day, across every session. */
export const DAILY_SUMMARY_CAP = 200;
const SUMMARY_TIMEOUT_MS = 30_000;
const TITLE_MAX = 80;
/** Turns kept on disk, for showing a session after it ended. */
const STORED_TURNS = 10;

/**
 * Asks a small model for a summary. Resolves to its reply, or undefined when no model is available.
 * Each harness supplies one (OMP: the tiny role, then smol; Pi: the configured or cheapest model).
 */
export type Summarize = (instructions: string, digest: string, signal: AbortSignal) => Promise<string | undefined>;

/** What a harness tells the tracker about its session. */
export interface SessionSource {
	sessionId: string;
	agent: AgentKind;
	project: string;
	/** The session's own name, when it has one. */
	title(): string | undefined;
	/** The current branch's entries, oldest first. */
	entries(): readonly TranscriptEntry[];
	/** OMP's open todo item and goal, for the digest. */
	extras?(): string[];
	/**
	 * False once the agent has moved to another session, so `entries` and `title` describe that one.
	 * Switch and clear events arrive after the move, so ending uses what was read before it.
	 */
	isCurrent?(): boolean;
}

/** A session as kept on disk. */
export interface StoredSession {
	session: WireSession;
	/** The last entry the summary covered: the same key never calls the model again. */
	summaryKey?: string;
	/** The newest turns, newest first, for an ended session's Session screen. */
	turns?: WireTurn[];
}

function safeName(sessionId: string): string {
	return /^[A-Za-z0-9_-]{1,100}$/.test(sessionId) ? sessionId : sha256Hex(sessionId).slice(0, 40);
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function writeJson(file: string, value: unknown): void {
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	// Titles, summaries and prompts: for this user only.
	fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	fs.renameSync(temp, file);
}

/**
 * One small file per session under `sessions/`, so processes never write over each other: each writes only
 * the sessions it owns (and the leader marks ended the sessions of a process that died).
 */
export class SessionStore {
	readonly dir: string;

	constructor(
		home: string,
		private readonly now: () => number = Date.now,
	) {
		this.dir = path.join(home, "sessions");
	}

	private file(sessionId: string): string {
		return path.join(this.dir, `${safeName(sessionId)}.json`);
	}

	load(sessionId: string): StoredSession | undefined {
		const stored = readJson<StoredSession>(this.file(sessionId));
		return stored?.session?.sessionId === sessionId ? stored : undefined;
	}

	save(record: StoredSession): void {
		try {
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			writeJson(this.file(record.session.sessionId), record);
		} catch {
			// A full or read-only disk costs Home › Earlier this session, nothing more.
		}
	}

	/** Mark a session ended (its process went away without saying so). */
	markEnded(session: WireSession): WireSession {
		const stored = this.load(session.sessionId);
		const at = new Date(this.now()).toISOString();
		const ended: WireSession = { ...(stored?.session ?? session), state: "ended", status: "", stateSince: at, lastActivityAt: stored?.session.lastActivityAt ?? session.lastActivityAt };
		this.save({ ...(stored ?? {}), session: ended });
		return ended;
	}

	/** Ended sessions still within their 30 days, newest first. Older ones are deleted. */
	ended(): WireSession[] {
		return this.kept().filter(session => session.state === "ended");
	}

	/** Saved sessions that never said they ended: their process may have crashed. */
	unfinished(): WireSession[] {
		return this.kept().filter(session => session.state !== "ended");
	}

	private kept(): WireSession[] {
		let names: string[];
		try {
			names = fs.readdirSync(this.dir).filter(name => name.endsWith(".json"));
		} catch {
			return [];
		}
		const kept: WireSession[] = [];
		for (const name of names) {
			const file = path.join(this.dir, name);
			const session = readJson<StoredSession>(file)?.session;
			if (!session?.sessionId) continue;
			if (this.expired(session)) {
				fs.rmSync(file, { force: true });
				continue;
			}
			kept.push(session);
		}
		return kept.sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
	}

	expired(session: WireSession): boolean {
		return this.now() - Date.parse(session.lastActivityAt) > ENDED_KEEP_MS;
	}

	/** Spend one of today's summary calls. False once the day's cap is reached. Every window shares the cap. */
	takeSummaryBudget(): boolean {
		const file = path.join(this.dir, "budget.json");
		const day = new Date(this.now()).toISOString().slice(0, 10);
		const take = (): boolean => {
			const budget = readJson<{ day?: string; count?: number }>(file);
			const count = budget?.day === day ? (budget.count ?? 0) : 0;
			if (count >= DAILY_SUMMARY_CAP) return false;
			writeJson(file, { day, count: count + 1 });
			return true;
		};
		try {
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			// Windows summarise at the same time; the lock keeps one from writing over another's count.
			return withLock(this.dir, take);
		} catch {
			return false;
		}
	}
}

export interface TrackerOptions {
	store: SessionStore;
	/** The model call, when this harness has one right now. */
	summarize?: () => Summarize | undefined;
	/** `/pager summaries off` turns model calls off; summaries then fall back to the agent's own words. */
	summariesOn?: () => boolean;
	/** Whether a resumed session with history but no summary is worth a call (a device is paired). */
	backfill?: () => boolean;
	summaryDelayMs?: number;
	statusThrottleMs?: number;
	now?: () => number;
}

interface Live {
	source: SessionSource;
	session: WireSession;
	summaryKey?: string;
	/** Open questions from this session, by request id. */
	questions: Set<string>;
	/** The turns as last read, for ending a session its agent has already moved away from. */
	lastTurns: Turn[];
	summaryTimer?: ReturnType<typeof setTimeout>;
	summaryRun?: AbortController;
	statusTimer?: ReturnType<typeof setTimeout>;
	lastEmit: number;
	/** The status changed since the last emit, which the throttle held back. */
	held: boolean;
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function clipTitle(text: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** This process's main session: its state, status line and summary. */
export class SessionTracker {
	private live?: Live;
	private readonly listeners = new Set<(session: WireSession) => void>();
	private readonly now: () => number;
	private readonly summaryDelayMs: number;
	private readonly statusThrottleMs: number;

	constructor(private readonly options: TrackerOptions) {
		this.now = options.now ?? Date.now;
		this.summaryDelayMs = options.summaryDelayMs ?? 5000;
		this.statusThrottleMs = options.statusThrottleMs ?? 2000;
	}

	/** Called with a copy of the session whenever a device should hear about it. */
	subscribe(listener: (session: WireSession) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The session as devices see it, once it took its first prompt. */
	sessions(): WireSession[] {
		return this.live && this.live.session.turns > 0 ? [structuredClone(this.live.session)] : [];
	}

	/** A session started or was resumed in this process. A different one before it ends. */
	start(source: SessionSource): void {
		if (this.live?.source.sessionId === source.sessionId) {
			// Same session, another branch (tree navigation, a branch): list what this branch holds.
			const live = this.live;
			// A summary under way was for the branch it left.
			this.cancelSummary(live);
			live.source = source;
			const turns = this.readTurns(source);
			live.session.turns = turns.length;
			live.session.lastActivityAt = turns.at(-1)?.endedAt ?? live.session.lastActivityAt;
			live.session.title = this.titleOf(live, turns);
			this.save(turns);
			this.emit();
			const key = turns.at(-1)?.lastId;
			if (key && key !== live.summaryKey && live.session.state !== "working") this.scheduleSummary();
			return;
		}
		this.end();
		const now = this.now();
		const stored = this.options.store.load(source.sessionId);
		const turns = this.readTurns(source);
		const last = turns.at(-1);
		const session: WireSession = {
			sessionId: source.sessionId,
			agent: source.agent,
			title: "",
			project: source.project,
			state: "resting",
			status: "",
			stateSince: last?.endedAt ?? iso(now),
			summary: stored?.session.summary ?? "",
			lastActivityAt: last?.endedAt ?? iso(now),
			turns: turns.length,
			canPrompt: false,
			queued: 0,
		};
		this.live = { source, session, summaryKey: stored?.summaryKey, questions: new Set(), lastTurns: turns, lastEmit: 0, held: false };
		session.title = this.titleOf(this.live, turns);
		this.save(turns);
		this.emit();
		const key = last?.lastId;
		if (key && key !== this.live.summaryKey && (this.options.backfill?.() ?? false)) this.scheduleSummary();
	}

	/** A run began: work is under way, and a summary of the turn before it is no longer wanted. */
	runStart(): void {
		const live = this.live;
		if (!live) return;
		this.cancelSummary(live);
		const turns = this.readTurns(live.source);
		live.session.turns = Math.max(live.session.turns, turns.length, 1);
		if (live.session.title === "" || live.session.title === live.source.project) live.session.title = this.titleOf(live, turns);
		this.setState(live, live.questions.size > 0 ? "waiting" : "working", "thinking");
		// Keep a record while the run is going, so a crash mid-run leaves something to end.
		this.save(turns);
	}

	/** A tool started: the status line names the kind of work. */
	tool(toolName: string, args: unknown): void {
		const live = this.live;
		if (!live || live.session.state === "ended") return;
		if (live.session.state === "resting") {
			this.runStart();
		}
		this.setStatus(live, activityOf(toolName, args));
	}

	/** A tool finished; the model thinks about what it got. */
	toolEnd(): void {
		const live = this.live;
		if (!live || live.session.state !== "working") return;
		this.setStatus(live, "thinking");
	}

	/** The run settled: nothing will continue on its own. */
	runEnd(): void {
		const live = this.live;
		if (!live || live.session.state === "ended") return;
		const turns = this.readTurns(live.source);
		live.session.turns = Math.max(turns.length, live.session.turns);
		live.session.lastActivityAt = turns.at(-1)?.endedAt ?? iso(this.now());
		live.session.title = this.titleOf(live, turns);
		this.setState(live, live.questions.size > 0 ? "waiting" : "resting", "");
		this.save(turns);
		const key = turns.at(-1)?.lastId;
		if (key && key !== live.summaryKey) this.scheduleSummary();
	}

	/** One of this session's questions opened or closed. */
	question(sessionId: string, requestId: string, open: boolean): void {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return;
		if (open === live.questions.has(requestId)) return;
		if (open) live.questions.add(requestId);
		else live.questions.delete(requestId);
		if (live.questions.size > 0) this.setState(live, "waiting", "");
		else if (live.session.state === "waiting") this.setState(live, "working", "thinking");
	}

	/** The session was renamed. */
	retitle(): void {
		const live = this.live;
		if (!live) return;
		const title = this.titleOf(live, this.readTurns(live.source));
		if (title === live.session.title) return;
		live.session.title = title;
		this.emit();
	}

	/** The session ended here: the window closed or moved to another session. */
	end(): void {
		const live = this.live;
		if (!live) return;
		this.live = undefined;
		this.cancelSummary(live);
		clearTimeout(live.statusTimer);
		const current = live.source.isCurrent?.() ?? true;
		const turns = current ? this.readTurns(live.source) : live.lastTurns;
		if (turns.length === 0) return;
		const now = this.now();
		live.session.turns = turns.length;
		live.session.lastActivityAt = turns.at(-1)?.endedAt ?? live.session.lastActivityAt;
		if (current) live.session.title = this.titleOf(live, turns);
		live.session.state = "ended";
		live.session.status = "";
		live.session.stateSince = iso(now);
		// No model call can finish now; the agent's own last words stand in for a missing summary.
		if (!live.session.summary) live.session.summary = fallbackSummary(turns);
		this.saveRecord(live, turns);
		this.notify(live.session);
	}

	/** A page of this session's turns, or undefined when it isn't this process's. */
	turns(sessionId: string, before?: string): TurnsResponse | undefined {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId) return undefined;
		return { sessionId, ...turnsPage(this.readTurns(live.source), before) };
	}

	/** Stop timers and in-flight calls without ending the session (tests, shutdown after `end`). */
	dispose(): void {
		if (!this.live) return;
		this.cancelSummary(this.live);
		clearTimeout(this.live.statusTimer);
	}

	// --- inside

	private readTurns(source: SessionSource): Turn[] {
		if (source.isCurrent?.() === false) return this.live?.source === source ? this.live.lastTurns : [];
		let turns: Turn[];
		try {
			turns = turnsOf(source.entries());
		} catch {
			turns = [];
		}
		if (this.live?.source === source) this.live.lastTurns = turns;
		return turns;
	}

	private titleOf(live: Live, turns: readonly Turn[]): string {
		const named = live.source.title()?.trim();
		if (named) return clipTitle(named);
		const first = turns[0]?.prompt.split("\n").find(line => line.trim())?.trim();
		return clipTitle(first || live.source.project);
	}

	private setState(live: Live, state: SessionState, status: string): void {
		const changed = live.session.state !== state;
		live.session.state = state;
		live.session.status = state === "working" ? status : "";
		if (changed) live.session.stateSince = iso(this.now());
		live.session.lastActivityAt = iso(this.now());
		this.emit();
	}

	/** Status words alone change often; devices hear about it at most every two seconds. */
	private setStatus(live: Live, status: string): void {
		if (live.session.state !== "working" || live.session.status === status) return;
		live.session.status = status;
		const wait = live.lastEmit + this.statusThrottleMs - this.now();
		if (wait <= 0) {
			this.emit();
			return;
		}
		live.held = true;
		if (live.statusTimer) return;
		live.statusTimer = setTimeout(() => {
			live.statusTimer = undefined;
			if (this.live === live && live.held) this.emit();
		}, wait);
		live.statusTimer.unref?.();
	}

	private emit(): void {
		const live = this.live;
		if (!live) return;
		live.lastEmit = this.now();
		live.held = false;
		if (live.session.turns > 0) this.notify(live.session);
	}

	private notify(session: WireSession): void {
		const copy = structuredClone(session);
		for (const listener of this.listeners) listener(copy);
	}

	private save(turns: readonly Turn[]): void {
		if (this.live && turns.length > 0) this.saveRecord(this.live, turns);
	}

	private saveRecord(live: Live, turns: readonly Turn[]): void {
		this.options.store.save({
			session: live.session,
			summaryKey: live.summaryKey,
			turns: turnsPage(turns.slice(-STORED_TURNS)).turns,
		});
	}

	private cancelSummary(live: Live): void {
		clearTimeout(live.summaryTimer);
		live.summaryTimer = undefined;
		live.summaryRun?.abort();
		live.summaryRun = undefined;
	}

	/** A short wait first, so a follow-up prompt typed right away cancels the call. */
	private scheduleSummary(): void {
		const live = this.live;
		if (!live) return;
		this.cancelSummary(live);
		live.summaryTimer = setTimeout(() => void this.summarize(live), this.summaryDelayMs);
		live.summaryTimer.unref?.();
	}

	private async summarize(live: Live): Promise<void> {
		live.summaryTimer = undefined;
		const turns = this.readTurns(live.source);
		const key = turns.at(-1)?.lastId;
		if (!key || key === live.summaryKey || this.live !== live) return;
		const run = new AbortController();
		live.summaryRun = run;
		const timer = setTimeout(() => run.abort(), SUMMARY_TIMEOUT_MS);
		timer.unref?.();
		let summary: string | undefined;
		let cancelled = false;
		try {
			const call = (this.options.summariesOn?.() ?? true) ? this.options.summarize?.() : undefined;
			if (call && this.options.store.takeSummaryBudget()) {
				const digest = buildDigest({ title: live.session.title, turns, previousSummary: live.session.summary || undefined, extras: live.source.extras?.() });
				const reply = await call(SUMMARY_INSTRUCTIONS, digest, run.signal);
				if (reply) summary = cleanSummary(reply);
			}
		} catch {
			// Fall back below: a failed call never leaves the row blank.
		} finally {
			clearTimeout(timer);
			// A new run or the session's end cancelled it: this summary would already be out of date.
			cancelled = live.summaryRun !== run;
			if (!cancelled) live.summaryRun = undefined;
		}
		if (cancelled || this.live !== live || live.session.state === "working") return;
		live.summaryKey = key;
		live.session.summary = summary || fallbackSummary(turns) || live.session.summary;
		this.saveRecord(live, turns);
		this.emit();
	}
}
