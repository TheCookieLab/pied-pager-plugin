/**
 * Sessions a device starts (capability `launch`). The leader opens the agent in a detached `tmux` session in
 * a folder this computer already ran a session in. The new window is an ordinary agent window: Pied Pager
 * loads in it, its session is listed, it can ask questions and take prompts, and whoever sits down at the
 * desk can attach to it.
 *
 * The first prompt never goes on a command line. The leader keeps it in memory under a launch id and puts
 * only that id in the new window's environment; the window's own Pied Pager collects the prompt over the
 * loopback agent channel and hands it to its agent like any prompt from a device.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { appendAudit, PROMPT_KEY_TTL_MS, type PromptGate } from "./prompts";
import { type ProjectStore, type StoredProject } from "./projects";
import {
	type AgentKind,
	type EndReceipt,
	type EndRejectReason,
	type EndSubmission,
	LAUNCH_MAX,
	type LaunchReceipt,
	type LaunchRejectReason,
	type LaunchSubmission,
	type WireSession,
} from "./protocol";
import type { PagerRuntime } from "./runtime";
import type { DevicePrompt } from "./sessions";
import { type HostState, type PairedDevice, withLock } from "./state";

/** The variable that tells a new window's Pied Pager which launch it is. */
export const LAUNCH_ENV = "PIED_PAGER_LAUNCH";
/** The record of a window that closed is kept as long as an ended session stays listed. */
const RECORD_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** The most records of closed windows kept. An open window always keeps its own. */
const RECORDS_MAX = 200;
const LAUNCH_ID = /^[A-Za-z0-9_-]{16,64}$/;

// ---------------------------------------------------------------------------------------------
// Where a session nobody sits at lives

/** Holds agent windows nobody sits at. `tmux` in real life; tests stand in for it. */
export interface TerminalHost {
	/** Whether windows can be held here at all. */
	available(): boolean;
	/** How to start `agent`, as separate arguments; undefined when it isn't installed. */
	command(agent: AgentKind): string[] | undefined;
	/** Open a detached window called `name` running `command` in `cwd`, with `env` added. Rejects when it didn't open. */
	open(window: { name: string; cwd: string; command: readonly string[]; env: Readonly<Record<string, string>> }): Promise<void>;
	/** Close the window called `name`. Settles either way. */
	close(name: string): Promise<void>;
	/** The names of the windows open right now. */
	names(): Promise<string[]>;
	/** What to type at the desk to sit down at `name`. */
	attach(name: string): string;
}

/** Where `command` is on `PATH`, or undefined. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const file = path.join(dir, command);
		try {
			if (!fs.statSync(file).isFile()) continue;
			fs.accessSync(file, fs.constants.X_OK);
			return file;
		} catch {}
	}
	return undefined;
}

/** `tmux`'s arguments for a new detached window. Everything is its own argument: no shell reads any of it. */
export function tmuxOpenArgs(socket: string, window: { name: string; cwd: string; command: readonly string[]; env: Readonly<Record<string, string>> }): string[] {
	return [
		"-L",
		socket,
		"new-session",
		"-d",
		"-s",
		window.name,
		"-c",
		window.cwd,
		// A size to start from; it follows the terminal of whoever attaches.
		"-x",
		"160",
		"-y",
		"48",
		// Given a command as several arguments, tmux runs it directly.
		"env",
		...Object.entries(window.env).map(([key, value]) => `${key}=${value}`),
		...window.command,
	];
}

/** Variables an agent sets for what it runs. A new window is nobody's child, so it starts without them. */
const AGENT_ENV = ["PI_CODING_AGENT", "AI_AGENT", "TMUX", "TMUX_PANE", LAUNCH_ENV];

function run(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, [...args], { env, timeout: 10_000 }, (error, stdout, stderr) => {
			if (error) reject(new Error(String(stderr).trim() || error.message));
			else resolve(String(stdout));
		});
	});
}

/**
 * `tmux`, on a socket of Pied Pager's own (`tmux -L pied-pager`), so the windows a phone started stay apart
 * from the user's own tmux and `tmux -L pied-pager ls` lists exactly those.
 */
export class TmuxHost implements TerminalHost {
	constructor(
		private readonly state: Pick<HostState, "launchCommand">,
		private readonly socket = "pied-pager",
		private readonly env: () => NodeJS.ProcessEnv = () => process.env,
	) {}

	private tmux(): string | undefined {
		return process.platform === "win32" ? undefined : findOnPath("tmux", this.env());
	}

	private cleanEnv(): NodeJS.ProcessEnv {
		const env = { ...this.env() };
		for (const name of AGENT_ENV) delete env[name];
		return env;
	}

	available(): boolean {
		return this.tmux() !== undefined;
	}

	command(agent: AgentKind): string[] | undefined {
		const configured = this.state.launchCommand(agent);
		if (configured) return configured;
		// The full path, so the window doesn't depend on the `PATH` an older tmux server started with.
		const found = findOnPath(agent, this.env());
		return found ? [found] : undefined;
	}

	async open(window: { name: string; cwd: string; command: readonly string[]; env: Readonly<Record<string, string>> }): Promise<void> {
		const tmux = this.tmux();
		if (!tmux) throw new Error("tmux isn't installed");
		await run(tmux, tmuxOpenArgs(this.socket, window), this.cleanEnv());
	}

	async close(name: string): Promise<void> {
		const tmux = this.tmux();
		if (!tmux) return;
		try {
			// `=` matches the whole name, never a window that merely starts with it.
			await run(tmux, ["-L", this.socket, "kill-session", "-t", `=${name}`], this.cleanEnv());
		} catch {}
	}

	async names(): Promise<string[]> {
		const tmux = this.tmux();
		if (!tmux) return [];
		try {
			return (await run(tmux, ["-L", this.socket, "list-sessions", "-F", "#{session_name}"], this.cleanEnv())).split("\n").filter(Boolean);
		} catch {
			// No server: nothing is open.
			return [];
		}
	}

	attach(name: string): string {
		return `tmux -L ${this.socket} attach -t ${name}`;
	}
}

/** `pp-<folder>-<4 characters>`: a name tmux takes, that says where the window works. */
export function windowName(folder: string, random: () => string = () => randomBytes(3).toString("hex").slice(0, 4)): string {
	const safe = folder.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
	return `pp-${safe || "session"}-${random()}`;
}

// ---------------------------------------------------------------------------------------------
// Which windows a device started

/** One start, as kept on disk. Never the prompt. */
export interface LaunchRecord {
	launchId: string;
	/** The window's name in the terminal host. */
	name: string;
	deviceId: string;
	device: string;
	/** The folder's name. */
	project: string;
	agent: AgentKind;
	at: string;
	/** The key of the request that started it, so a window that comes to lead later still answers a retry with this start. */
	idempotencyKey?: string;
	/** The session the window runs, once it collected its prompt. */
	sessionId?: string;
	/** The agent took the prompt. Until then the start can still fail. */
	admitted?: boolean;
}

/** `<home>/launches.json`, so any window that comes to lead knows which sessions a device started. */
export class LaunchStore {
	private readonly file: string;

	constructor(
		private readonly home: string,
		private readonly now: () => number = Date.now,
	) {
		this.file = path.join(home, "launches.json");
	}

	list(): LaunchRecord[] {
		let stored: unknown;
		try {
			stored = (JSON.parse(fs.readFileSync(this.file, "utf8")) as { launches?: unknown }).launches;
		} catch {
			return [];
		}
		if (!Array.isArray(stored)) return [];
		return (stored as LaunchRecord[]).filter(record => typeof record?.launchId === "string" && typeof record.name === "string" && typeof record.at === "string");
	}

	find(launchId: string): LaunchRecord | undefined {
		return this.list().find(record => record.launchId === launchId);
	}

	/** The start `deviceId` asked for under `idempotencyKey`, if one is on record. */
	byKey(deviceId: string, idempotencyKey: string): LaunchRecord | undefined {
		return this.list().find(record => record.deviceId === deviceId && record.idempotencyKey === idempotencyKey);
	}

	private change(update: (records: LaunchRecord[]) => LaunchRecord[]): void {
		try {
			withLock(this.home, () => {
				const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
				fs.writeFileSync(temp, `${JSON.stringify({ launches: update(this.list()) }, null, 2)}\n`, { mode: 0o600 });
				fs.renameSync(temp, this.file);
			});
		} catch {}
	}

	add(record: LaunchRecord): void {
		this.change(records => [...records.filter(existing => existing.launchId !== record.launchId), record]);
	}

	remove(launchId: string): void {
		this.change(records => records.filter(record => record.launchId !== launchId));
	}

	setSession(launchId: string, sessionId: string): void {
		this.change(records => records.map(record => (record.launchId === launchId ? { ...record, sessionId } : record)));
	}

	setAdmitted(launchId: string): void {
		this.change(records => records.map(record => (record.launchId === launchId ? { ...record, admitted: true } : record)));
	}

	/**
	 * Forget old starts: those from before the keep time, and all but the latest {@link RECORDS_MAX}. A window
	 * named in `open` keeps its record however old it is, because ending it, attaching to it and counting it
	 * all go by that record.
	 */
	prune(open: readonly string[]): void {
		const names = new Set(open);
		const now = this.now();
		this.change(records => {
			const closed = records.filter(record => !names.has(record.name) && now - Date.parse(record.at) <= RECORD_KEEP_MS).slice(-RECORDS_MAX);
			const kept = new Set(closed);
			return records.filter(record => names.has(record.name) || kept.has(record));
		});
	}
}

/** The windows a device started that are open now, for `/pager status`. */
export async function openLaunches(store: LaunchStore, host: Pick<TerminalHost, "names">): Promise<LaunchRecord[]> {
	const names = new Set(await host.names());
	return store.list().filter(record => names.has(record.name));
}

// ---------------------------------------------------------------------------------------------
// The leader's side

/** What the leader hands the new window: its first prompt, and what to type at the desk to sit down at it. */
export interface LaunchHandoff {
	prompt: DevicePrompt;
	attach: string;
}

interface Pending {
	name: string;
	deviceId: string;
	device: string;
	project: string;
	agent: AgentKind;
	idempotencyKey: string;
	/** Gone once the window collected it: a prompt is handed over once. */
	prompt?: DevicePrompt;
	timer?: ReturnType<typeof setTimeout>;
}

export interface LaunchesOptions {
	state: HostState;
	gate: PromptGate;
	host: TerminalHost;
	projects: ProjectStore;
	store: LaunchStore;
	/** How long a new window has to take its prompt before the start counts as failed. */
	waitMs: number;
	/** Whether a session carrying `launchId` is listed, which only one whose agent took the prompt is. */
	listed?: (launchId: string) => boolean;
	now?: () => number;
}

/** Starts and ends the sessions devices ask for. Only the leader has one. */
export class Launches {
	private readonly pending = new Map<string, Pending>();
	/** Starts under way by device and idempotency key, so a retry that overtakes the first shares its answer. */
	private readonly starting = new Map<string, Promise<LaunchReceipt>>();
	private readonly now: () => number;
	constructor(private readonly options: LaunchesOptions) {
		this.now = options.now ?? Date.now;
	}

	/** Start a session for `device`, or say why not. */
	async launch(submission: LaunchSubmission, device: PairedDevice): Promise<LaunchReceipt> {
		const { gate } = this.options;
		const checked = await gate.checkLaunch(submission, device, () => this.kept(submission, device));
		if ("replay" in checked) return checked.replay;
		if ("reason" in checked) return this.refuse(submission, device, undefined, checked.reason as LaunchRejectReason, checked.retryAfterSeconds);
		const id = `${device.deviceId}\n${submission.idempotencyKey}`;
		const under = this.starting.get(id);
		if (under) return under;
		const started = this.start(submission, device).finally(() => this.starting.delete(id));
		this.starting.set(id, started);
		return started;
	}

	/**
	 * The receipt of a start an earlier leader took under this key, whose agent took the prompt. The window and
	 * its record outlive that leader; the receipts it kept in memory don't, and without this the retry would
	 * start a second session.
	 */
	private kept(submission: LaunchSubmission, device: PairedDevice): LaunchReceipt | undefined {
		const record = this.options.store.byKey(device.deviceId, submission.idempotencyKey);
		// One of this leader's own is answered from memory, or is still under way.
		if (!record || this.pending.has(record.launchId) || !this.tookThePrompt(record)) return undefined;
		if (this.now() - Date.parse(record.at) > PROMPT_KEY_TTL_MS) return undefined;
		const receipt: LaunchReceipt = { status: "starting", launchId: record.launchId, idempotencyKey: submission.idempotencyKey, at: record.at };
		this.options.gate.rememberLaunch(device.deviceId, receipt);
		return receipt;
	}

	/** Whether the agent in `record`'s window took its prompt: the window said so, or its session is listed as that start. */
	private tookThePrompt(record: LaunchRecord): boolean {
		if (record.admitted) return true;
		if (!record.sessionId || !this.options.listed?.(record.launchId)) return false;
		this.options.store.setAdmitted(record.launchId);
		return true;
	}

	/**
	 * A window an earlier leader opened under this key whose agent never took the prompt, as far as anyone can
	 * tell: the prompt, and the wait for the agent, went with that leader. Calling it started would cost the
	 * device its words, so the window makes way for the one this request starts, which brings the prompt again.
	 */
	private async clearStranded(submission: LaunchSubmission, device: PairedDevice): Promise<void> {
		const { host, store, state } = this.options;
		const record = store.byKey(device.deviceId, submission.idempotencyKey);
		if (!record || this.pending.has(record.launchId) || this.tookThePrompt(record)) return;
		await host.close(record.name);
		store.remove(record.launchId);
		appendAudit(state.home, { at: new Date(this.now()).toISOString(), kind: "launch", deviceId: record.deviceId, device: record.device, sessionId: "", project: record.project, agent: record.agent, outcome: "failed" });
	}

	private refuse(submission: LaunchSubmission, device: PairedDevice, project: StoredProject | undefined, reason: LaunchRejectReason, retryAfterSeconds?: number): LaunchReceipt {
		appendAudit(this.options.state.home, {
			at: new Date(this.now()).toISOString(),
			kind: "launch",
			deviceId: device.deviceId,
			device: device.name,
			sessionId: "",
			...(project ? { project: project.name } : {}),
			agent: submission.agent,
			outcome: reason,
			chars: submission.text.length,
		});
		return { status: "rejected", idempotencyKey: submission.idempotencyKey, reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
	}

	private async start(submission: LaunchSubmission, device: PairedDevice): Promise<LaunchReceipt> {
		const { gate, host, projects, store, state } = this.options;
		const project = projects.find(submission.projectId);
		if (!project) return this.refuse(submission, device, undefined, "unknown_project");
		const command = host.command(submission.agent);
		if (!command) return this.refuse(submission, device, project, "agent_unavailable");
		if (!host.available()) return this.refuse(submission, device, project, "no_terminal_host");
		await this.clearStranded(submission, device);
		const open = await host.names();
		// Records only grow here, and here the open windows are known: the ones still running keep theirs.
		store.prune(open);
		const opening = [...this.pending.values()].filter(pending => !open.includes(pending.name)).length;
		if (open.length + opening >= LAUNCH_MAX) return this.refuse(submission, device, project, "too_many");

		// It counts against the device's rate like any prompt, whether or not the window comes up.
		gate.spend(device.deviceId);
		const launchId = randomBytes(16).toString("base64url");
		const name = windowName(project.name);
		const at = new Date(this.now()).toISOString();
		const pending: Pending = {
			name,
			deviceId: device.deviceId,
			device: device.name,
			project: project.name,
			agent: submission.agent,
			idempotencyKey: submission.idempotencyKey,
			prompt: { text: submission.text, deliverAs: "followUp", idempotencyKey: submission.idempotencyKey, deviceId: device.deviceId, deviceName: device.name },
		};
		this.pending.set(launchId, pending);
		store.add({ launchId, name, deviceId: device.deviceId, device: device.name, project: project.name, agent: submission.agent, at, idempotencyKey: submission.idempotencyKey });
		// Logged before the window opens, so what the window does next reads in order.
		appendAudit(state.home, { at, kind: "launch", deviceId: device.deviceId, device: device.name, sessionId: "", project: project.name, agent: submission.agent, outcome: "starting", chars: submission.text.length });
		try {
			await host.open({ name, cwd: project.path, command, env: { [LAUNCH_ENV]: launchId } });
		} catch {
			return this.fail(launchId) ?? this.refuse(submission, device, project, "failed");
		}
		// A quick window can collect its prompt and say how it went before its opening returns here: its word stands.
		if (this.pending.get(launchId) === pending) {
			pending.timer = setTimeout(() => void this.fail(launchId), this.options.waitMs);
			pending.timer.unref?.();
		} else if (!store.find(launchId)) {
			// It was given up (and closed, logged and remembered as failed) meanwhile.
			return { status: "rejected", idempotencyKey: submission.idempotencyKey, reason: "failed" };
		}
		const receipt: LaunchReceipt = { status: "starting", launchId, idempotencyKey: submission.idempotencyKey, at };
		gate.rememberLaunch(device.deviceId, receipt);
		return receipt;
	}

	/** The window never took its prompt: close it, and let the device's next retry hear so. */
	private fail(launchId: string): LaunchReceipt | undefined {
		const pending = this.pending.get(launchId);
		if (!pending) return undefined;
		this.pending.delete(launchId);
		clearTimeout(pending.timer);
		const { gate, host, store, state } = this.options;
		void host.close(pending.name);
		store.remove(launchId);
		const receipt: LaunchReceipt = { status: "rejected", idempotencyKey: pending.idempotencyKey, reason: "failed" };
		gate.rememberLaunch(pending.deviceId, receipt);
		appendAudit(state.home, { at: new Date(this.now()).toISOString(), kind: "launch", deviceId: pending.deviceId, device: pending.device, sessionId: "", project: pending.project, agent: pending.agent, outcome: "failed" });
		return receipt;
	}

	/** The new window asks for its prompt. It gets it once. */
	collect(launchId: string, sessionId: string): LaunchHandoff | undefined {
		const pending = this.pending.get(launchId);
		const prompt = pending?.prompt;
		if (!pending || !prompt) return undefined;
		pending.prompt = undefined;
		this.options.store.setSession(launchId, sessionId);
		return { prompt, attach: this.options.host.attach(pending.name) };
	}

	/** The new window says whether its agent took the prompt. */
	settle(launchId: string, started: boolean): void {
		const { gate, host, store } = this.options;
		const pending = this.pending.get(launchId);
		if (!pending) {
			// The leader changed while the window was handing the prompt to its agent: the record is all there is.
			const record = store.find(launchId);
			if (!record?.sessionId || record.admitted) return;
			if (started) {
				store.setAdmitted(launchId);
				return;
			}
			void host.close(record.name);
			store.remove(launchId);
			if (record.idempotencyKey) gate.rememberLaunch(record.deviceId, { status: "rejected", idempotencyKey: record.idempotencyKey, reason: "failed" });
			return;
		}
		// Only a window that collected the prompt can say how it went.
		if (pending.prompt) return;
		if (!started) {
			void this.fail(launchId);
			return;
		}
		clearTimeout(pending.timer);
		this.pending.delete(launchId);
		store.setAdmitted(launchId);
	}

	/** Close a session a device started. `session` is the one the request names, when it is listed. */
	async end(submission: EndSubmission, device: PairedDevice, session: WireSession | undefined): Promise<EndReceipt> {
		const { gate, host, store, state } = this.options;
		const rejected = (reason: EndRejectReason): EndReceipt => ({ status: "rejected", sessionId: submission.sessionId, reason });
		const checked = await gate.checkEnd(submission, device);
		if ("reason" in checked) return rejected(checked.reason as EndRejectReason);
		if ("replay" in checked) return rejected("bad_signature");
		if (!session) return rejected("unknown_session");
		const record = session.launchId ? store.find(session.launchId) : undefined;
		if (!record || record.sessionId !== session.sessionId) return rejected("not_launched");
		await host.close(record.name);
		if ((await host.names()).includes(record.name)) return rejected("failed");
		const at = new Date(this.now()).toISOString();
		// Ending it twice is the same as ending it once; only the first is worth a line in the log.
		if (session.state !== "ended") {
			appendAudit(state.home, { at, kind: "end", deviceId: device.deviceId, device: device.name, sessionId: session.sessionId, project: session.project, outcome: "ended" });
		}
		return { status: "ended", sessionId: session.sessionId, at };
	}

	/** Stop the timers. Windows that are starting carry on; a later leader doesn't know their prompts. */
	stop(): void {
		for (const pending of this.pending.values()) clearTimeout(pending.timer);
		this.pending.clear();
	}
}

// ---------------------------------------------------------------------------------------------
// The new window's side

/** The launch id this process was started with, when it was started for a device. */
export function launchIdOf(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const id = env[LAUNCH_ENV];
	return id && LAUNCH_ID.test(id) ? id : undefined;
}

/**
 * Called once this window's session is tracked. If a device started this window, collect its first prompt
 * from the leader and hand it to the agent. The variable goes at once, so it happens once per process and
 * nothing the agent runs inherits it.
 */
export async function takeLaunch(runtime: Pick<PagerRuntime, "state" | "bridge" | "sessions">, sessionId: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const launchId = launchIdOf(env);
	delete env[LAUNCH_ENV];
	if (!launchId) return;
	const { state, bridge, sessions } = runtime;
	await bridge.start();
	const handoff = await bridge.collectLaunch(launchId, sessionId);
	if (!handoff) return;
	// The leader checked the grant; the device's name comes from this computer's records all the same.
	const device = state.device(handoff.prompt.deviceId);
	if (!device || !sessions.launched(sessionId, { launchId, deviceName: device.name, attach: handoff.attach })) {
		bridge.settleLaunch(launchId, false);
		return;
	}
	const receipt = await sessions.prompt(sessionId, { ...handoff.prompt, deviceName: device.name });
	const started = receipt.status !== "rejected";
	// Before the leader hears, which closes the window: its last word to devices mustn't read as a start.
	if (!started) sessions.notLaunched(sessionId);
	bridge.settleLaunch(launchId, started);
}
