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
import { closedFollow, finishFor } from "./follow";
import { type ProjectStore, projectId } from "./projects";
import { type AuditEntry, appendAudit, promptPreview } from "./prompts";
import {
	type AgentKind,
	COMPACTING_STATUS,
	type CompactReceipt,
	type CompactRejectReason,
	MODELS_MAX,
	type ModelReceipt,
	type ModelRejectReason,
	type ModelsResponse,
	type PromptDelivery,
	type PromptReceipt,
	type SessionState,
	type StopReceipt,
	THINKING_LEVELS,
	type TurnFrom,
	type TurnsResponse,
	type WireFollow,
	type WireModel,
	type WireSession,
	type WireTurn,
} from "./protocol";
import { withLock } from "./state";
import { activityOf, buildDigest, cleanSummary, fallbackSummary, SUMMARY_INSTRUCTIONS, type TranscriptEntry, type Turn, turnsOf, turnsPage, wholeTurn } from "./transcript";

/** Ended sessions stay listed this long after their last activity. */
export const ENDED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Summary calls per computer per day, across every session. */
export const DAILY_SUMMARY_CAP = 200;
const SUMMARY_TIMEOUT_MS = 30_000;
const TITLE_MAX = 80;
/** Turns kept on disk, for showing a session after it ended. */
const STORED_TURNS = 10;
/** Device prompts remembered per session, for marking their turns. */
const REMOTE_KEPT = 30;
/** How long the agent has to refuse a prompt before the receipt says it took it. */
const ADMIT_WAIT_MS = 400;
const PROMPT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
/** A window that keeps working in its folder says so again this often, so the folder stays listed for new sessions. */
const PROJECT_RECORD_MS = 60 * 60 * 1000;
/** A compaction that hasn't ended by now is given up on, so a session can't read `compacting` for good. */
export const COMPACT_MAX_MS = 10 * 60 * 1000;

/** The tests drive real agents over RPC, and list those sessions as if they were windows. */
export function listsRpc(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PIED_PAGER_RPC_SESSIONS === "1";
}

/**
 * Asks a small model for a summary. Resolves to its reply, or undefined when no model is available.
 * Each harness supplies one (OMP: the tiny role, then smol; Pi: the configured or cheapest model).
 */
export type Summarize = (instructions: string, digest: string, signal: AbortSignal) => Promise<string | undefined>;

/** How a harness hands a device's prompt to its agent. */
export interface PromptPort {
	/**
	 * Give the agent `text` as a plain user message, never expanding slash commands or templates. Rejects
	 * when the agent didn't take it; may stay pending until the run it starts ends.
	 */
	send(text: string, deliverAs: PromptDelivery): Promise<void>;
	/** No run is going. */
	isIdle(): boolean;
	/** End the run that is going. */
	abort(): void;
	/** Tell whoever sits at the terminal. */
	notify(text: string): void;
}

/** How a harness says what its session runs on, and changes it for a device. */
export interface ModelPort {
	/** The model and thinking level right now, as the agent names them. */
	current(): { model?: WireModel; thinking?: string };
	/** The thinking levels the current model offers, lowest first. */
	thinkingLevels(): string[];
	/** The models the user is signed in to. */
	available(): WireModel[];
	/**
	 * Run this session on another model, for this session only: what the next window starts on stays as it
	 * was. Changes nothing unless it resolves `switched`.
	 */
	setModel(provider: string, id: string): Promise<"switched" | "unknown_model" | "no_auth">;
	/** Set the thinking level. The agent moves it to the nearest one the model offers. */
	setThinking(level: string): void;
}

/** How an agent's compaction ended. `nothing`: there was nothing to compact, so nothing changed. */
export type CompactOutcome = "compacted" | "nothing" | "cancelled" | "failed";

/** How a harness compacts its session for a device, and says how full its context is. */
export interface CompactPort {
	/**
	 * Compact the session's context as `/compact` does at the keyboard, with the agent's own settings. Resolves
	 * when the agent finished or gave up. Aborting `signal` cancels it.
	 */
	compact(signal: AbortSignal): Promise<CompactOutcome>;
	/** How full the model's context window is, 0 to 100; undefined while the agent can't say. */
	percent(): number | undefined;
}

/**
 * How a compaction that threw ended. Both agents say "Nothing to compact" or "Already compacted" when there
 * was nothing to do, and "cancelled" when someone stopped it.
 */
export function compactFailure(error: unknown, stopped: boolean): CompactOutcome {
	const message = error instanceof Error ? error.message : String(error ?? "");
	if (stopped || /cancell?ed|aborted/i.test(message)) return "cancelled";
	return /nothing to compact|already compacted/i.test(message) ? "nothing" : "failed";
}

/** A device's change of model, as the process running the session gets it (the leader checked its signature). */
export interface DeviceModelChange {
	/** Both "" to leave the model alone. */
	provider: string;
	modelId: string;
	/** "" to leave the thinking level alone. */
	thinking: string;
	deviceId: string;
	deviceName: string;
}

const MODEL_FIELD_MAX = 200;
const KNOWN_THINKING = new Set<string>(THINKING_LEVELS);

/** A model as it goes to devices: nothing an agent's catalog holds beyond who serves it, its id and its name. */
export function wireModel(model: { provider?: unknown; id?: unknown; name?: unknown } | undefined): WireModel | undefined {
	if (!model || typeof model.provider !== "string" || typeof model.id !== "string") return undefined;
	if (!model.provider || !model.id || model.provider.length > MODEL_FIELD_MAX || model.id.length > MODEL_FIELD_MAX) return undefined;
	const name = typeof model.name === "string" ? promptPreview(model.name, TITLE_MAX) : "";
	return { provider: model.provider, id: model.id, name: name || model.id };
}

/** A thinking level devices know, or "" for one they don't (an agent's own, such as Oh My Pi's `inherit`). */
export function wireThinking(level: unknown): string {
	return typeof level === "string" && KNOWN_THINKING.has(level) ? level : "";
}

function sameModel(a: WireModel | undefined, b: WireModel | undefined): boolean {
	return a?.provider === b?.provider && a?.id === b?.id && a?.name === b?.name;
}

/** A device's prompt, as the process running the session gets it (the leader checked its signature). */
export interface DevicePrompt {
	text: string;
	deliverAs: PromptDelivery;
	idempotencyKey: string;
	deviceId: string;
	deviceName: string;
}

/** A run that ended and is worth a banner. */
export interface SessionFinish {
	sessionId: string;
	project: string;
	/** The first sentence of the agent's last reply, or "" to leave it out. The relay never gets it. */
	said: string;
}

/** What a harness tells the tracker about its session. */
export interface SessionSource {
	sessionId: string;
	agent: AgentKind;
	project: string;
	/** The session's working directory, absolute. Remembered on this computer so a device can start a session there; never sent. */
	cwd?: string;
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
	/** Taking prompts from devices; harnesses without it list the session as one that can't be prompted. */
	prompts?: PromptPort;
	/** Saying which model it runs on, and switching it for a device. */
	models?: ModelPort;
	/** Compacting its context for a device. */
	compaction?: CompactPort;
}

/** A prompt a device sent, so its turn can say where it came from. */
interface RemotePrompt {
	/** sha256 of the text. */
	hash: string;
	deviceName: string;
	at: number;
	/** The last turn before it was sent: only a turn after this one can be it. */
	after?: string;
	/** The turn it became, once seen. */
	turnId?: string;
}

/** A session as kept on disk. */
export interface StoredSession {
	session: WireSession;
	/** The last entry the summary covered: the same key never calls the model again. */
	summaryKey?: string;
	/** The newest turns, newest first, for an ended session's Session screen. */
	turns?: WireTurn[];
	/** Prompts devices sent, newest last. */
	remote?: RemotePrompt[];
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

	/** False when it couldn't be written. */
	save(record: StoredSession): boolean {
		try {
			fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			writeJson(this.file(record.session.sessionId), record);
			return true;
		} catch {
			// A full or read-only disk costs Home › Earlier this session, and Follow through its reminder.
			return false;
		}
	}

	/** Mark a session ended (its process went away without saying so). */
	markEnded(session: WireSession): WireSession {
		const stored = this.load(session.sessionId);
		const at = new Date(this.now()).toISOString();
		const ended: WireSession = { ...(stored?.session ?? session), state: "ended", status: "", canPrompt: false, queued: 0, stateSince: at, lastActivityAt: stored?.session.lastActivityAt ?? session.lastActivityAt };
		const follow = closedFollow(ended.follow, at);
		if (follow) ended.follow = follow;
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
	/** Where `audit.jsonl` lives; no audit without it (tests). */
	auditHome?: string;
	/** Where the folders sessions ran in are remembered, for starting new ones from a device. */
	projects?: ProjectStore;
	/** `/pager summaries off` turns model calls off; summaries then fall back to the agent's own words. */
	summariesOn?: () => boolean;
	/** Whether a resumed session with history but no summary is worth a call (a device is paired). */
	backfill?: () => boolean;
	/** Runs at least this long get a finish banner; 0, or leaving it out, means none do. */
	finishBannerSeconds?: () => number;
	/** The wait after a run settles before its summary and its finish banner, for a follow-up prompt to cancel both. */
	summaryDelayMs?: number;
	statusThrottleMs?: number;
	now?: () => number;
}

/** A compaction a device asked for that hasn't ended. */
interface Compacting {
	/** Aborting it cancels the compaction. */
	stop: AbortController;
	/** Gives up on an agent that never says how it went. */
	ceiling?: ReturnType<typeof setTimeout>;
	/** Since when the session had been resting: compacting isn't a run, so it rests since then afterwards too. */
	restingSince: string;
	/** Prompts devices sent meanwhile. They go to the agent, in order, once it has compacted. */
	held: Array<{ prompt: DevicePrompt; mark: RemotePrompt }>;
}

interface Live {
	source: SessionSource;
	session: WireSession;
	summaryKey?: string;
	/** Open questions from this session, by request id. */
	questions: Set<string>;
	/** The turns as last read, for ending a session its agent has already moved away from. */
	lastTurns: Turn[];
	remote: RemotePrompt[];
	summaryTimer?: ReturnType<typeof setTimeout>;
	/** When the run that is going began. A run that continues by itself keeps its first start. */
	runAt?: number;
	/** A device stopped the run that is going, so whoever holds it knows it ended. */
	stopped?: boolean;
	compacting?: Compacting;
	/**
	 * The prompts that waited for a compaction, while they are being handed to the agent. One that arrives
	 * meanwhile joins the end, so it can't overtake them.
	 */
	draining?: Compacting["held"];
	/** When this session's folder was last remembered. */
	projectAt?: number;
	finishTimer?: ReturnType<typeof setTimeout>;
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
	// Terminal icon fonts keep their icons in Unicode's private-use areas, which phones draw as an empty box.
	// An agent's titling model can leave the end of its own wrapper on the name: "Fix the gate</title".
	const flat = text.replace(/\p{Co}/gu, "").replace(/\s+/g, " ").trim().replace(/\s*<\/title>?$/i, "");
	return flat.length <= TITLE_MAX ? flat : `${flat.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** This process's main session: its state, status line and summary. */
export class SessionTracker {
	private live?: Live;
	/** Receipts by device and idempotency key, so a retry through a new leader still never sends twice. */
	private readonly receipts = new Map<string, { receipt: PromptReceipt; at: number }>();
	/** Prompts being handed to the agent right now, by device and idempotency key. */
	private readonly admitting = new Map<string, Promise<PromptReceipt>>();
	private readonly listeners = new Set<(session: WireSession) => void>();
	private readonly finishListeners = new Set<(finish: SessionFinish) => void>();
	private readonly now: () => number;
	/** Follow through's task in this window: it hears when a device stops the run, and when the session ends. */
	follower?: { stop(idle: boolean): void; forget(): void };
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

	/** Called when a run finished that is worth a banner. */
	subscribeFinishes(listener: (finish: SessionFinish) => void): () => void {
		this.finishListeners.add(listener);
		return () => this.finishListeners.delete(listener);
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
			// A summary under way was for the branch it left, and whoever moved it is at the keyboard.
			this.cancelSummary(live);
			clearTimeout(live.finishTimer);
			live.source = source;
			live.session.canPrompt = source.prompts !== undefined;
			this.readModel(live);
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
			canPrompt: source.prompts !== undefined,
			queued: 0,
		};
		// The same id the folder list gives it, which is made from the resolved path.
		if (source.cwd && path.isAbsolute(source.cwd)) session.projectId = projectId(path.resolve(source.cwd));
		// A task its window left open never resumes.
		const follow = closedFollow(stored?.session.follow, iso(now));
		if (follow) session.follow = follow;
		this.live = { source, session, summaryKey: stored?.summaryKey, questions: new Set(), lastTurns: turns, remote: stored?.remote ?? [], lastEmit: 0, held: false };
		this.readModel(this.live);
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
		clearTimeout(live.finishTimer);
		// What follows a stop is a run of its own.
		if (live.stopped) live.runAt = undefined;
		live.stopped = undefined;
		live.runAt ??= this.now();
		this.rememberProject(live);
		// Oh My Pi never says when its model changes, so each run looks.
		this.readModel(live);
		const turns = this.readTurns(live.source);
		live.session.turns = Math.max(live.session.turns, turns.length, 1);
		this.fillTitle(live, turns);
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
		this.fillTitle(live);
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
		// A settled run has taken every follow-up that was waiting.
		live.session.queued = 0;
		this.readModel(live);
		this.setState(live, live.questions.size > 0 ? "waiting" : "resting", "");
		this.save(turns);
		const key = turns.at(-1)?.lastId;
		if (key && key !== live.summaryKey) this.scheduleSummary();
		this.scheduleFinish(live, turns);
	}

	/** One of this session's questions opened or closed. */
	question(sessionId: string, requestId: string, open: boolean): void {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return;
		if (open === live.questions.has(requestId)) return;
		if (open) live.questions.add(requestId);
		else live.questions.delete(requestId);
		// A question is what brings someone to look, so it shouldn't arrive under a bare project name.
		if (open) this.fillTitle(live);
		if (live.questions.size > 0) this.setState(live, "waiting", "");
		else if (live.session.state === "waiting") this.setState(live, "working", "thinking");
	}

	/** A session that takes a prompt makes its folder one a device can start a session in. */
	private rememberProject(live: Live): void {
		const { projects } = this.options;
		const { cwd, agent } = live.source;
		if (!projects || !cwd) return;
		const now = this.now();
		if (live.projectAt !== undefined && now - live.projectAt < PROJECT_RECORD_MS) return;
		live.projectAt = now;
		projects.record(cwd, agent);
	}

	/**
	 * A device started this window. Whoever sits down at the terminal reads how to get to it. Devices hear who
	 * started it, and which start it was, with the session's next update: its first run starting. Nothing goes
	 * out before that, because a device takes a session carrying its `launchId` as word that the agent took the
	 * prompt. False when `sessionId` isn't this window's session.
	 */
	launched(sessionId: string, launch: { launchId: string; deviceName: string; attach: string }): boolean {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return false;
		live.session.startedBy = { kind: "device", deviceName: launch.deviceName };
		live.session.launchId = launch.launchId;
		live.source.prompts?.notify(`📟 Started from ${launch.deviceName}. At your desk: ${launch.attach}`);
		return true;
	}

	/** The agent didn't take the first prompt after all, so this is no session a device started. */
	notLaunched(sessionId: string): void {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId) return;
		delete live.session.startedBy;
		delete live.session.launchId;
	}

	/** The task `/pager follow` watches here, or how the last one ended. */
	follow(): WireFollow | undefined {
		return this.live?.session.follow;
	}

	/** Change what devices hear about it, and keep it on disk. False when it couldn't be saved. */
	setFollow(follow: WireFollow | undefined): boolean {
		const live = this.live;
		if (!live) return false;
		if (follow) live.session.follow = follow;
		else delete live.session.follow;
		const turns = this.readTurns(live.source);
		const saved = turns.length > 0 && this.saveRecord(live, turns);
		this.emit();
		return saved;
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
		this.follower?.forget();
		this.cancelSummary(live);
		clearTimeout(live.finishTimer);
		clearTimeout(live.statusTimer);
		// A compaction still going is the agent's to finish. Its signal stays quiet: by now it could reach another session.
		clearTimeout(live.compacting?.ceiling);
		live.compacting = undefined;
		const current = live.source.isCurrent?.() ?? true;
		const turns = current ? this.readTurns(live.source) : live.lastTurns;
		if (turns.length === 0) return;
		const now = this.now();
		live.session.turns = turns.length;
		live.session.lastActivityAt = turns.at(-1)?.endedAt ?? live.session.lastActivityAt;
		if (current) live.session.title = this.titleOf(live, turns);
		live.session.state = "ended";
		live.session.status = "";
		live.session.canPrompt = false;
		live.session.queued = 0;
		live.session.stateSince = iso(now);
		const follow = closedFollow(live.session.follow, iso(now));
		if (follow) live.session.follow = follow;
		// No model call can finish now; the agent's own last words stand in for a missing summary.
		if (!live.session.summary) live.session.summary = fallbackSummary(turns);
		this.saveRecord(live, turns);
		this.notify(live.session);
	}

	/** A page of this session's turns, or undefined when it isn't this process's. */
	turns(sessionId: string, before?: string): TurnsResponse | undefined {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId) return undefined;
		const turns = this.readTurns(live.source);
		return { sessionId, ...turnsPage(turns, before, this.senderOf(live, turns)) };
	}

	/** One of this session's turns, whole; undefined when the session isn't this process's or has no such turn. */
	turn(sessionId: string, turnId: string): WireTurn | undefined {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId) return undefined;
		const turns = this.readTurns(live.source);
		return wholeTurn(turns, turnId, this.senderOf(live, turns));
	}

	/**
	 * Hand a device's prompt to the agent. The leader already checked the device may prompt and the
	 * signature; this checks the session can take it, and never sends the same prompt twice.
	 */
	async prompt(sessionId: string, prompt: DevicePrompt): Promise<PromptReceipt> {
		const id = `${prompt.deviceId}\n${prompt.idempotencyKey}`;
		const known = this.receipts.get(id);
		if (known && this.now() - known.at <= PROMPT_RECEIPT_TTL_MS) return known.receipt;
		// A retry that arrives while the first is still being admitted shares its delivery, so it can't run twice.
		const pending = this.admitting.get(id);
		if (pending) return pending;
		const admitted = this.admit(id, sessionId, prompt).finally(() => this.admitting.delete(id));
		this.admitting.set(id, admitted);
		return admitted;
	}

	private async admit(id: string, sessionId: string, prompt: DevicePrompt): Promise<PromptReceipt> {
		const live = this.live;
		const base = { sessionId, idempotencyKey: prompt.idempotencyKey };
		const reject = (reason: "session_ended" | "not_supported" | "waiting_on_question" | "dropped"): PromptReceipt => ({ status: "rejected", ...base, reason });
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return reject("session_ended");
		const port = live.source.prompts;
		if (!port) return reject("not_supported");
		if (live.questions.size > 0) return reject("waiting_on_question");
		if (live.compacting) return this.hold(live, live.compacting.held, "after compacting", id, prompt);
		if (live.draining) return this.hold(live, live.draining, "after the ones before it", id, prompt);

		const idle = port.isIdle();
		const before = this.readTurns(live.source).at(-1)?.id;
		let refused = false;
		// Marked before it's handed over: the agent may write the turn before this hears the prompt was taken.
		const mark: Live["remote"][number] = { hash: sha256Hex(prompt.text), deviceName: prompt.deviceName, at: this.now(), ...(before ? { after: before } : {}) };
		live.remote = [...live.remote, mark].slice(-REMOTE_KEPT);
		const sent = port.send(prompt.text, prompt.deliverAs).catch(() => {
			refused = true;
		});
		// The agent refuses at once or not at all; a prompt that starts a run may resolve only when it ends.
		await Promise.race([sent, new Promise(resolve => setTimeout(resolve, ADMIT_WAIT_MS).unref?.())]);
		const receipt: PromptReceipt = refused ? reject("dropped") : { status: idle ? "started" : "queued", ...base, at: iso(this.now()) };
		this.audit(live, { kind: "prompt", deviceId: prompt.deviceId, device: prompt.deviceName, deliverAs: prompt.deliverAs, outcome: refused ? "dropped" : receipt.status, text: prompt.text, chars: prompt.text.length });
		if (refused) {
			live.remote = live.remote.filter(remote => remote !== mark);
			port.notify(`📟 ${prompt.deviceName} sent a prompt, but the agent didn't take it.`);
		} else {
			const when = idle ? "" : prompt.deliverAs === "steer" ? " (interrupting)" : " (after this run)";
			port.notify(`📟 Prompt from ${prompt.deviceName}${when}: ${promptPreview(prompt.text)}`);
			if (!idle && prompt.deliverAs === "followUp" && this.live === live) {
				live.session.queued += 1;
				this.emit();
			}
		}
		this.keepReceipt(id, receipt);
		return receipt;
	}

	private keepReceipt(id: string, receipt: PromptReceipt): void {
		this.receipts.set(id, { receipt, at: this.now() });
		for (const [key, entry] of this.receipts) {
			if (this.receipts.size <= 500 && this.now() - entry.at <= PROMPT_RECEIPT_TTL_MS) break;
			this.receipts.delete(key);
		}
	}

	/**
	 * A prompt that arrives while the session compacts waits for it: an agent refuses a prompt mid-compaction, or
	 * keeps it back itself. One that arrives while those are handed over waits behind them. The device hears
	 * `queued`, as for a prompt sent during a run.
	 */
	private hold(live: Live, held: Compacting["held"], when: string, id: string, prompt: DevicePrompt): PromptReceipt {
		const before = this.readTurns(live.source).at(-1)?.id;
		const mark: RemotePrompt = { hash: sha256Hex(prompt.text), deviceName: prompt.deviceName, at: this.now(), ...(before ? { after: before } : {}) };
		live.remote = [...live.remote, mark].slice(-REMOTE_KEPT);
		held.push({ prompt, mark });
		const receipt: PromptReceipt = { status: "queued", sessionId: live.source.sessionId, idempotencyKey: prompt.idempotencyKey, at: iso(this.now()) };
		this.audit(live, { kind: "prompt", deviceId: prompt.deviceId, device: prompt.deviceName, deliverAs: prompt.deliverAs, outcome: "queued", text: prompt.text, chars: prompt.text.length });
		live.source.prompts?.notify(`📟 Prompt from ${prompt.deviceName} (${when}): ${promptPreview(prompt.text)}`);
		live.session.queued += 1;
		this.emit();
		this.keepReceipt(id, receipt);
		return receipt;
	}

	/**
	 * Hand the agent the prompts that waited for a compaction, in the order they came. Each hand-over can take
	 * a moment, and a prompt that arrives during it joins the end of the same line (`admit`), so the loop below
	 * reaches it after the ones that came first.
	 */
	private async deliverHeld(live: Live, held: Compacting["held"]): Promise<void> {
		live.draining = held;
		try {
			for (const { prompt, mark } of held) {
				const port = live.source.prompts;
				if (this.live !== live || live.session.state === "ended" || !port) return;
				// The first starts a run, and the ones behind it wait for that run like any follow-up.
				const idle = port.isIdle();
				let refused = false;
				const sent = port.send(prompt.text, prompt.deliverAs).catch(() => {
					refused = true;
				});
				await Promise.race([sent, new Promise(resolve => setTimeout(resolve, ADMIT_WAIT_MS).unref?.())]);
				if (this.live !== live) return;
				if (refused) {
					live.remote = live.remote.filter(remote => remote !== mark);
					this.audit(live, { kind: "prompt", deviceId: prompt.deviceId, device: prompt.deviceName, deliverAs: prompt.deliverAs, outcome: "dropped", text: prompt.text, chars: prompt.text.length });
					port.notify(`📟 ${prompt.deviceName} sent a prompt, but the agent didn't take it.`);
				}
				if ((refused || idle) && live.session.queued > 0) {
					live.session.queued -= 1;
					this.emit();
				}
			}
		} finally {
			// Cleared in the same step the loop ends in, so no prompt can join a line nobody is reading.
			if (live.draining === held) live.draining = undefined;
		}
	}

	/** End the run that is going, for a device. */
	stop(sessionId: string, device: { deviceId: string; deviceName: string }): StopReceipt {
		const live = this.live;
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return { status: "rejected", sessionId, reason: "session_ended" };
		const port = live.source.prompts;
		if (!port) return { status: "rejected", sessionId, reason: "not_supported" };
		if (live.compacting) {
			// Nothing is running but the compaction, and Stop means that.
			live.compacting.stop.abort();
			port.notify(`📟 ${device.deviceName} stopped the compaction.`);
			this.audit(live, { kind: "stop", deviceId: device.deviceId, device: device.deviceName, outcome: "stopped" });
			return { status: "stopped", sessionId, at: iso(this.now()) };
		}
		const idle = port.isIdle();
		if (!idle) {
			live.stopped = true;
			port.abort();
			port.notify(`📟 ${device.deviceName} stopped this run.`);
		}
		this.follower?.stop(idle);
		this.audit(live, { kind: "stop", deviceId: device.deviceId, device: device.deviceName, outcome: idle ? "idle" : "stopped" });
		return { status: idle ? "idle" : "stopped", sessionId, at: iso(this.now()) };
	}

	/**
	 * The agent's model or thinking level may have changed, at the keyboard or from a device: devices hear
	 * when it did. Harnesses call it on the agent's own events, or every so often where it has none.
	 */
	modelChanged(): void {
		const live = this.live;
		if (!live || live.session.state === "ended") return;
		if (this.readModel(live)) this.emit();
	}

	/** What this session runs on and what it could; undefined when it isn't this process's, or it can't say. */
	models(sessionId: string): ModelsResponse | undefined {
		const live = this.live;
		const port = live?.source.models;
		if (!live || !port || live.source.sessionId !== sessionId || live.session.state === "ended") return undefined;
		if (this.readModel(live)) this.emit();
		const current = live.session.model;
		let listed: WireModel[] = [];
		let thinkingLevels: string[] = [];
		try {
			listed = port.available();
			thinkingLevels = port.thinkingLevels().filter(level => KNOWN_THINKING.has(level));
		} catch {
			// An agent that can't list right now still says what it runs on.
		}
		// The one it runs on leads, then the rest of its provider, then the others as the agent ordered them.
		const seen = new Set<string>();
		const models: WireModel[] = [];
		const ordered = [...(current ? [current] : []), ...listed.filter(model => model.provider === current?.provider), ...listed];
		for (const model of ordered) {
			const key = `${model.provider}\n${model.id}`;
			if (seen.has(key) || models.length >= MODELS_MAX) continue;
			seen.add(key);
			models.push(model);
		}
		const context = this.contextOf(live);
		return { sessionId, ...(current ? { current } : {}), thinking: live.session.thinking ?? "", thinkingLevels, models, ...(context ? { context } : {}) };
	}

	/** How full the session's context is, for a window that can compact it. */
	private contextOf(live: Live): ModelsResponse["context"] {
		const port = live.source.compaction;
		if (!port) return undefined;
		let percent: number | undefined;
		try {
			percent = port.percent();
		} catch {
			// An agent that can't say right now can still compact.
		}
		return typeof percent === "number" && Number.isFinite(percent) ? { percent: Math.min(100, Math.max(0, Math.round(percent))) } : {};
	}

	/**
	 * Compact the session's context for a device, as `/compact` does at the keyboard. The leader already checked
	 * the device may prompt and the signature. Only a resting session compacts: at the keyboard, compacting ends
	 * the run that is going. The receipt says it started; the session says how it ended.
	 */
	async compact(sessionId: string, device: { deviceId: string; deviceName: string }): Promise<CompactReceipt> {
		const live = this.live;
		const reject = (reason: CompactRejectReason): CompactReceipt => ({ status: "rejected", sessionId, reason });
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return reject("session_ended");
		const port = live.source.compaction;
		if (!port) return reject("not_supported");
		const audit = (outcome: string) => this.audit(live, { kind: "compact", deviceId: device.deviceId, device: device.deviceName, outcome });
		const refuse = (reason: CompactRejectReason): CompactReceipt => {
			audit(reason);
			return reject(reason);
		};
		// The log reads the same whether the agent said "nothing to compact" at once or a moment later.
		const auditWord = (outcome: CompactOutcome) => (outcome === "nothing" ? "nothing_to_compact" : outcome);
		if (live.compacting || live.session.state !== "resting" || live.source.prompts?.isIdle() === false) return refuse("busy");

		const at = this.now();
		const compacting: Compacting = { stop: new AbortController(), restingSince: live.session.stateSince, held: [] };
		live.compacting = compacting;
		compacting.ceiling = setTimeout(() => compacting.stop.abort(), COMPACT_MAX_MS);
		compacting.ceiling.unref?.();
		let outcome: CompactOutcome | undefined;
		let call: Promise<CompactOutcome>;
		try {
			call = port.compact(compacting.stop.signal);
		} catch (error) {
			call = Promise.resolve(compactFailure(error, false));
		}
		const ended = call
			.catch((error): CompactOutcome => compactFailure(error, compacting.stop.signal.aborted))
			.then(result => {
				outcome = result;
			});
		// An agent with nothing to compact says so at once, and then nothing happened that a device should see.
		await Promise.race([ended, new Promise(resolve => setTimeout(resolve, ADMIT_WAIT_MS).unref?.())]);
		if (outcome === "nothing" || outcome === "failed") {
			this.compacted(live, compacting, undefined);
			return refuse(outcome === "nothing" ? "nothing_to_compact" : "failed");
		}
		live.source.prompts?.notify(`📟 ${device.deviceName} is compacting this session.`);
		if (outcome) {
			audit(auditWord(outcome));
			this.compacted(live, compacting, outcome);
		} else {
			if (this.live === live && live.compacting === compacting && live.session.state === "resting") this.setState(live, "working", COMPACTING_STATUS);
			void ended.then(() => {
				audit(auditWord(outcome ?? "failed"));
				this.compacted(live, compacting, outcome ?? "failed");
			});
		}
		return { status: "compacting", sessionId, at: iso(at) };
	}

	/**
	 * A compaction ended: the session says how (unless nothing happened), goes back to resting since when it
	 * was, and the prompts that waited go to the agent.
	 */
	private compacted(live: Live, compacting: Compacting, outcome: CompactOutcome | undefined): void {
		clearTimeout(compacting.ceiling);
		// The window moved on or closed meanwhile: that session ended as it stood.
		if (live.compacting !== compacting || this.live !== live) return;
		live.compacting = undefined;
		if (outcome) live.session.compaction = { outcome, at: iso(this.now()) };
		const rest = () => {
			// A run that began meanwhile has the status by now, and is left alone.
			if (this.live !== live || live.session.state !== "working" || live.session.status !== COMPACTING_STATUS) return false;
			live.session.state = "resting";
			live.session.status = "";
			live.session.stateSince = compacting.restingSince;
			live.session.lastActivityAt = iso(this.now());
			return true;
		};
		if (compacting.held.length === 0) {
			// An ask the agent turned down at once changed nothing a device saw.
			if (!rest() && !outcome) return;
			this.emit();
			this.save(live.lastTurns);
			// A summary that came due while it compacted was dropped as out of date.
			const key = live.lastTurns.at(-1)?.lastId;
			if (key && key !== live.summaryKey && live.session.state === "resting") this.scheduleSummary();
			return;
		}
		// With prompts waiting it goes from compacting straight to the run the first one starts.
		this.emit();
		void this.deliverHeld(live, compacting.held).then(() => {
			if (rest()) this.emit();
		});
	}

	/**
	 * Switch the session's model, its thinking level, or both, for a device. The leader already checked the
	 * device may prompt and the signature. It takes effect at once, mid-run included, as it does at the keyboard.
	 */
	async setModel(sessionId: string, change: DeviceModelChange): Promise<ModelReceipt> {
		const live = this.live;
		const reject = (reason: ModelRejectReason): ModelReceipt => ({ status: "rejected", sessionId, reason });
		if (!live || live.source.sessionId !== sessionId || live.session.state === "ended") return reject("session_ended");
		const port = live.source.models;
		if (!port) return reject("not_supported");
		const asked = change.provider ? `${change.provider}/${change.modelId}` : undefined;
		const audit = (outcome: string) =>
			this.audit(live, { kind: "model", deviceId: change.deviceId, device: change.deviceName, outcome, ...(asked ? { model: asked } : {}), ...(change.thinking ? { thinking: change.thinking } : {}) });
		const refuse = (reason: ModelRejectReason): ModelReceipt => {
			audit(reason);
			return reject(reason);
		};
		const before = { model: live.session.model, thinking: live.session.thinking ?? "" };
		try {
			if (change.provider) {
				const outcome = await port.setModel(change.provider, change.modelId);
				if (outcome !== "switched") return refuse(outcome);
			}
			// The window may have moved to another session while the agent switched.
			if (this.live !== live) return refuse("session_ended");
			if (change.thinking) port.setThinking(change.thinking);
		} catch {
			if (this.live === live && this.readModel(live)) this.emit();
			return refuse("failed");
		}
		if (this.readModel(live)) this.emit();
		const { model } = live.session;
		const thinking = live.session.thinking ?? "";
		audit("switched");
		const modelMoved = !sameModel(before.model, model);
		const thinkingMoved = before.thinking !== thinking && thinking !== "";
		if (modelMoved && model) {
			live.source.prompts?.notify(`📟 ${change.deviceName} switched the model to ${model.name}${change.thinking && thinkingMoved ? `, thinking ${thinking}` : ""}.`);
		} else if (thinkingMoved) {
			live.source.prompts?.notify(`📟 ${change.deviceName} set thinking to ${thinking}.`);
		}
		return { status: "switched", sessionId, ...(model ? { model } : {}), thinking, at: iso(this.now()) };
	}

	/** Stop timers and in-flight calls without ending the session (tests, shutdown after `end`). */
	dispose(): void {
		if (!this.live) return;
		this.cancelSummary(this.live);
		clearTimeout(this.live.finishTimer);
		clearTimeout(this.live.statusTimer);
		clearTimeout(this.live.compacting?.ceiling);
	}

	// --- inside

	private audit(live: Live, entry: Omit<AuditEntry, "at" | "sessionId" | "project">): void {
		if (!this.options.auditHome) return;
		appendAudit(this.options.auditHome, { at: iso(this.now()), sessionId: live.source.sessionId, project: live.source.project, ...entry });
	}

	/** Read what the session runs on from its agent. True when that changed what devices are told. */
	private readModel(live: Live): boolean {
		const port = live.source.models;
		// A window that moved on describes its new session.
		if (!port || live.source.isCurrent?.() === false) return false;
		let now: { model?: WireModel; thinking?: string };
		try {
			now = port.current();
		} catch {
			return false;
		}
		const model = wireModel(now.model);
		const thinking = wireThinking(now.thinking);
		if (live.session.thinking === thinking && sameModel(live.session.model, model)) return false;
		if (model) live.session.model = model;
		else delete live.session.model;
		live.session.thinking = thinking;
		return true;
	}

	/** Who sent each turn's prompt: a device for prompts that came from one, else the keyboard. */
	private senderOf(live: Live, turns: readonly Turn[]): (turn: Turn) => TurnFrom {
		if (live.remote.length === 0) return () => ({ kind: "local" });
		const claimed = new Map<string, string>();
		for (const remote of live.remote) if (remote.turnId) claimed.set(remote.turnId, remote.deviceName);
		for (const remote of live.remote) {
			if (remote.turnId) continue;
			// The first turn added after it was sent with the same words, not already another prompt's. A turn typed
			// at the keyboard just before, with the same words, sits at or before the boundary and can't claim it.
			const boundary = remote.after ? turns.findIndex(candidate => candidate.id === remote.after) : -1;
			const turn = turns.find(
				(candidate, index) =>
					index > boundary &&
					!claimed.has(candidate.id) &&
					Date.parse(candidate.startedAt) >= remote.at - 60_000 &&
					sha256Hex(candidate.prompt) === remote.hash,
			);
			if (!turn) continue;
			remote.turnId = turn.id;
			claimed.set(turn.id, remote.deviceName);
		}
		return turn => {
			const deviceName = claimed.get(turn.id);
			return deviceName ? { kind: "device", deviceName } : { kind: "local" };
		};
	}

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

	/**
	 * A fresh session's run starts before its prompt is saved, so its title begins as the project name.
	 * Look again until the first prompt has been read; after that only a rename (`retitle`) changes it.
	 */
	private fillTitle(live: Live, turns?: readonly Turn[]): void {
		if (live.session.title !== "" && live.session.title !== live.source.project) return;
		if (!turns && live.lastTurns.length > 0) return;
		live.session.title = this.titleOf(live, turns ?? this.readTurns(live.source));
	}

	private titleOf(live: Live, turns: readonly Turn[]): string {
		const named = live.source.title()?.trim();
		const first = turns[0]?.prompt.split("\n").find(line => line.trim())?.trim();
		return clipTitle(named ?? "") || clipTitle(first ?? "") || clipTitle(live.source.project);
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

	private saveRecord(live: Live, turns: readonly Turn[]): boolean {
		return this.options.store.save({
			session: live.session,
			summaryKey: live.summaryKey,
			turns: turnsPage(turns.slice(-STORED_TURNS), undefined, this.senderOf(live, turns)).turns,
			...(live.remote.length > 0 ? { remote: live.remote } : {}),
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

	/** Say that the run which just settled finished, if it was long enough and nothing follows it. */
	private scheduleFinish(live: Live, turns: readonly Turn[]): void {
		const { runAt, stopped } = live;
		// Settling can be reported twice; the first one counts.
		if (runAt === undefined) return;
		const how = finishFor(live.session.follow, runAt);
		// A followed task is one run, from its first start to its outcome.
		if (how === "hold") return;
		live.runAt = undefined;
		live.stopped = undefined;
		clearTimeout(live.finishTimer);
		const least = this.options.finishBannerSeconds?.() ?? 0;
		if (how === "quiet" || least <= 0 || stopped || this.now() - runAt < least * 1000) return;
		const finish: SessionFinish = { sessionId: live.source.sessionId, project: live.source.project, said: how === "neutral" ? "" : fallbackSummary(turns) };
		live.finishTimer = setTimeout(() => {
			// A question since then has its own banner, and work since then isn't finished.
			if (this.live !== live || live.session.state !== "resting") return;
			for (const listener of this.finishListeners) listener(finish);
		}, this.summaryDelayMs);
		live.finishTimer.unref?.();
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
