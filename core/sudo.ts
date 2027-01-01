/**
 * Remote Sudo (capability `sudo`), the plugin's side: carrying bytes between the module that runs inside
 * sudo (`sudo/`, see docs/protocol.md) and the iPhone that signs them.
 *
 * Nothing here can approve anything. The module builds the message and checks the signature against a key
 * only root can change; this process runs as the user, as the agent does, so sudo doesn't trust it. What it
 * decides is only whether to bother the phone: Remote Sudo is on, sudo trusts a phone that can be reached,
 * and an agent window here started that sudo. Anything else is answered "no", and sudo goes on to its
 * password step.
 *
 * - {@link SudoListener} runs in the leader and owns the socket the module connects to.
 * - {@link SudoDesk} runs in every window and turns a sudo of its own into a request in that window's book.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey, type KeyObject, verify as verifySignature } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { fromBase64 } from "./crypto";
import type { SudoPrompt } from "./protocol";
import type { AnswerCheck, Question } from "./question";
import type { RemoteAnswer, RequestBook } from "./requests";
import type { PairedDevice } from "./state";

/** The longest message the module sends. */
const MESSAGE_MAX = 16_384;
/** An approval is good for this long at most, whatever a message claims. */
const ANSWER_MS = 2 * 60 * 1000;
/** Stop asking this long before the module does, so an answer never arrives just too late. */
const EXPIRY_MARGIN_MS = 1000;
/** The module gives up after a second without an answer, so a slow sender or a slow `ps` is no use to it. */
const READ_MS = 1000;
const PROCESSES_MS = 700;
const CONNECTIONS_MAX = 16;
/** This many denials in a row, and sudo goes straight to its password step for a while. */
const DENIALS_BEFORE_PAUSE = 2;
const PAUSE_MS = 2 * 60 * 1000;
const STEP_MAX = 4000;
/** macOS keeps a Unix socket's path in 104 bytes, the last one zero. */
export const SOCKET_PATH_MAX = 103;

// ---------------------------------------------------------------------------------------------
// This computer

/** What Remote Sudo needs from the computer. Tests stand in for it. */
export interface SudoSystem {
	/** A Mac whose sudo reads `sudo_local` (macOS 14 or later). */
	supported: boolean;
	/** What the setup command wrote for the module: who may approve, and where to ask. */
	settingsFile: string;
	uid: number;
	/** This agent window's process. */
	pid: number;
	/** The parent of every running process. */
	parents(): Promise<Map<number, number>>;
	/** The setup script's own words: `off`, `on <fingerprint>` or `repair <what's wrong>`. */
	check(): Promise<string>;
	setupScript: string;
	/** Whether the signed module is there to install (npm has it, a source checkout doesn't). */
	hasModule(): boolean;
	/** Put text on the clipboard; false when that didn't work. */
	copy(text: string): Promise<boolean>;
}

const SUDO_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../sudo");
const SETUP_SCRIPT = path.join(SUDO_FOLDER, "setup.sh");

function run(file: string, args: string[], timeout: number): Promise<string | undefined> {
	return new Promise(resolve => {
		execFile(file, args, { timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => resolve(error ? undefined : stdout));
	});
}

export async function processParents(): Promise<Map<number, number>> {
	const parents = new Map<number, number>();
	for (const line of ((await run("/bin/ps", ["-A", "-o", "pid=,ppid="], PROCESSES_MS)) ?? "").split("\n")) {
		const [pid, parent] = line.trim().split(/\s+/).map(Number);
		if (pid && parent) parents.set(pid, parent);
	}
	return parents;
}

function copyToClipboard(text: string): Promise<boolean> {
	return new Promise(resolve => {
		const child = spawn("/usr/bin/pbcopy", { stdio: ["pipe", "ignore", "ignore"], timeout: 2000 });
		child.on("error", () => resolve(false));
		child.on("close", code => resolve(code === 0));
		child.stdin.on("error", () => {});
		child.stdin.end(text);
	});
}

export function sudoSystem(overrides: Partial<SudoSystem> = {}): SudoSystem {
	return {
		supported: process.platform === "darwin" && Number.parseInt(os.release(), 10) >= 23,
		settingsFile: "/Library/PiedPager/sudo.conf",
		uid: process.getuid?.() ?? 0,
		pid: process.pid,
		parents: processParents,
		check: async () => (await run("/bin/bash", [SETUP_SCRIPT, "check"], 10_000))?.trim() || "repair The check didn't finish. Try again in a moment.",
		setupScript: SETUP_SCRIPT,
		hasModule: () => fs.existsSync(path.join(SUDO_FOLDER, "pam_piedpager.so")),
		copy: copyToClipboard,
		...overrides,
	};
}

export function sudoSocketPath(home: string): string {
	return path.resolve(home, "sudo.sock");
}

/** What the setup command installed for one user. */
export interface InstalledSudo {
	hostId: string;
	socket: string;
	/** Keys whose signature sudo accepts, as the module spells them: x9.63 in lowercase hex. */
	keys: string[];
}

/** Read the module's settings for `uid`; undefined when there are none. The module does its own, stricter reading. */
export function installedSudo(settingsFile: string, uid: number): InstalledSudo | undefined {
	let text: string;
	try {
		text = fs.readFileSync(settingsFile, "utf8");
	} catch {
		return undefined;
	}
	const [version, ...lines] = text.split("\n");
	if (version !== "pied-pager-sudo 1") return undefined;
	const found: InstalledSudo = { hostId: "", socket: "", keys: [] };
	let mine = false;
	for (const line of lines) {
		const space = line.indexOf(" ");
		const [name, value] = [line.slice(0, space), line.slice(space + 1)];
		if (name === "user") mine = value === String(uid);
		else if (!mine) continue;
		else if (name === "host") found.hostId = value;
		else if (name === "socket") found.socket = value;
		else if (name === "key") found.keys.push(value.toLowerCase());
	}
	return found.keys.length > 0 ? found : undefined;
}

/** A device's sudo key the way the module's settings spell it. */
export function keyHex(publicKey: string): string {
	return Buffer.from(fromBase64(publicKey) ?? []).toString("hex");
}

/** Which key is asked to sign: the first 32 hex digits of its SHA-256. */
export function sudoKeyId(publicKey: string): string {
	return createHash("sha256").update(fromBase64(publicKey) ?? new Uint8Array()).digest("hex").slice(0, 32);
}

/** The key id as people compare it: eight groups of four, as the iPhone and the setup command show it. */
export function sudoFingerprint(publicKey: string): string {
	return sudoKeyId(publicKey).replace(/.{4}(?=.)/g, "$& ");
}

// ---------------------------------------------------------------------------------------------
// The message

const TAG = Buffer.from("PP1-sudo\n");
const NUMBER = /^(0|[1-9][0-9]{0,15})$/;
const INPUTS = ["null", "terminal", "pipe", "file", "socket", "other"];
const VARIABLES = 6;

/** The fields the plugin acts on. The phone reads the whole message for itself. */
export interface SudoMessage {
	hostId: string;
	uid: number;
	expiresAt: number;
}

/** Read the module's message. Undefined unless every field is there, well formed, and nothing follows the last. */
export function readSudoMessage(bytes: Buffer): SudoMessage | undefined {
	if (bytes.length > MESSAGE_MAX || !bytes.subarray(0, TAG.length).equals(TAG)) return undefined;
	const fields: Buffer[] = [];
	for (let at = TAG.length; at < bytes.length; ) {
		if (at + 4 > bytes.length) return undefined;
		const end = at + 4 + bytes.readUInt32BE(at);
		if (end > bytes.length) return undefined;
		fields.push(bytes.subarray(at + 4, end));
		at = end;
	}
	const text = (index: number) => fields[index]?.toString("latin1") ?? "";
	const [uid, issuedAt, expiresAt, count] = [text(3), text(7), text(8), text(10 + VARIABLES)];
	if (fields[0]?.length !== 32 || text(5) !== "sudo" || !INPUTS.includes(text(9))) return undefined;
	if (![uid, issuedAt, expiresAt, count].every(value => NUMBER.test(value))) return undefined;
	if (!fields.slice(10, 10 + VARIABLES).every(field => field.length === 0 || field[0] === 0x3d)) return undefined;
	const args = fields.length - (11 + VARIABLES);
	if (args < 1 || Number(count) !== args) return undefined;
	return { hostId: fields[1]!.toString("utf8"), uid: Number(uid), expiresAt: Number(expiresAt) };
}

/** How long there is left to answer `message`, 0 when it is too late. */
function timeLeft(message: SudoMessage, now: number): number {
	return Math.max(0, Math.min(message.expiresAt - now, ANSWER_MS) - EXPIRY_MARGIN_MS);
}

// ---------------------------------------------------------------------------------------------
// The leader: the module's socket

/** One sudo waiting for the phone, as the leader hands it to the window it belongs to. */
export interface SudoAsk {
	/** The exact bytes to sign, base64. */
	message: string;
	keyId: string;
}

/** `asking` once the request is out; then `signed`, or `no` (which can also come first). */
export type SudoReply = { state: "asking" } | { state: "no" } | { state: "signed"; signature: string };

/** Hands an ask to a window. The returned function withdraws it: sudo stopped waiting. */
export type SudoWindow = (ask: SudoAsk, reply: (reply: SudoReply) => void) => () => void;

export interface SudoRoutes {
	/** The id of a key that sudo accepts, on a phone that can be asked right now. */
	keyId(): string | undefined;
	/** The agent window that runs as process `pid`. */
	window(pid: number): SudoWindow | undefined;
}

const NO = Buffer.alloc(65);
const ASKING = Buffer.concat([Buffer.from([2]), Buffer.alloc(64)]);

/** The nearest ancestor of `pid` that `find` knows, or nothing: that sudo isn't an agent's. */
export function findAncestor<T>(pid: number, parents: ReadonlyMap<number, number>, find: (pid: number) => T | undefined): T | undefined {
	const seen = new Set<number>();
	for (let at = parents.get(pid); at !== undefined && at > 1 && !seen.has(at); at = parents.get(at)) {
		const found = find(at);
		if (found !== undefined) return found;
		seen.add(at);
	}
	return undefined;
}

/** Listens for the module. One connection is one sudo, asked about once. */
export class SudoListener {
	private readonly server: net.Server;
	/** Open connections, each with what ends it. */
	private readonly connections = new Set<() => void>();
	private inode?: number;

	private constructor(
		readonly file: string,
		private readonly hostId: string,
		private readonly system: SudoSystem,
		private readonly routes: SudoRoutes,
	) {
		this.server = net.createServer(socket => this.accept(socket));
	}

	/** Only the leader may call this: it takes over the path from whichever window led before. */
	static async open(file: string, hostId: string, system: SudoSystem, routes: SudoRoutes): Promise<SudoListener> {
		const listener = new SudoListener(file, hostId, system, routes);
		if (Buffer.byteLength(file) > SOCKET_PATH_MAX) throw new Error("The socket's path is too long.");
		fs.rmSync(file, { force: true });
		await new Promise<void>((resolve, reject) => {
			listener.server.once("error", reject);
			listener.server.listen(file, resolve);
		});
		// The folder is this user's alone already; the module also insists that the socket is theirs.
		fs.chmodSync(file, 0o600);
		listener.inode = fs.statSync(file).ino;
		listener.server.on("error", () => {});
		listener.server.unref();
		return listener;
	}

	/** Whether the path still leads here. */
	get listening(): boolean {
		try {
			return this.server.listening && fs.statSync(this.file).ino === this.inode;
		} catch {
			return false;
		}
	}

	stop(): void {
		for (const end of [...this.connections]) end();
		this.server.close();
	}

	private accept(socket: net.Socket): void {
		socket.on("error", () => {});
		if (this.connections.size >= CONNECTIONS_MAX) {
			socket.end(NO);
			return;
		}
		let withdraw: (() => void) | undefined;
		let over = false;
		let asked = false;
		/** The last word, or none when sudo left. Either way the window hears it's over. */
		const finish = (last?: Buffer) => {
			if (over) return;
			over = true;
			clearTimeout(timer);
			this.connections.delete(end);
			withdraw?.();
			if (last) socket.end(last);
			else socket.destroy();
		};
		const end = () => finish(NO);
		this.connections.add(end);
		const timer = setTimeout(end, READ_MS);
		timer.unref?.();
		socket.on("close", () => finish());
		socket.on("end", () => finish());

		let data = Buffer.alloc(0);
		socket.on("data", (chunk: Buffer) => {
			if (over) return;
			data = Buffer.concat([data, chunk]);
			// The module sends one frame and then only listens.
			if (asked || data.length > 8 + MESSAGE_MAX) return finish(NO);
			if (data.length < 8) return;
			const size = 4 + data.readUInt32BE(0);
			if (size <= 8 || size > 8 + MESSAGE_MAX || data.length > size) return finish(NO);
			if (data.length < size) return;
			asked = true;
			clearTimeout(timer);
			const message = data.subarray(8);
			void this.route(data.readUInt32BE(4), message)
				.catch(() => undefined)
				.then(found => {
					if (over) return;
					if (!found) return finish(NO);
					const stop = found.window({ message: message.toString("base64"), keyId: found.keyId }, reply => {
						if (over) return;
						if (reply.state === "asking") return void socket.write(ASKING);
						const signature = reply.state === "signed" ? fromBase64(reply.signature) : undefined;
						finish(signature?.length === 64 ? Buffer.concat([Buffer.from([1]), signature]) : NO);
					});
					if (over) stop();
					else withdraw = stop;
				});
		});
	}

	/** Who to ask about this sudo, or nobody. */
	private async route(pid: number, bytes: Buffer): Promise<{ window: SudoWindow; keyId: string } | undefined> {
		const message = readSudoMessage(bytes);
		if (!message || message.hostId !== this.hostId || message.uid !== this.system.uid || timeLeft(message, Date.now()) === 0) return undefined;
		const keyId = this.routes.keyId();
		if (!keyId) return undefined;
		const window = findAncestor(pid, await this.system.parents(), ancestor => this.routes.window(ancestor));
		return window && { window, keyId };
	}
}

// ---------------------------------------------------------------------------------------------
// The agent's running steps

interface Step {
	sessionId: string;
	/** The shell command, when the tool is the shell. */
	command?: string;
	toolCallId: string;
	subagent: boolean;
}

/**
 * Tool calls running in this process right now. Oh My Pi gives each subagent its own copy of the extension,
 * so the list hangs off the process rather than this module.
 */
const STEPS = Symbol.for("pied-pager.running-steps");
const steps = ((globalThis as Record<symbol, unknown>)[STEPS] ??= new Map()) as Map<string, Step>;

export const runningSteps = {
	start(sessionId: string, call: { toolCallId: string; toolName: string; args: unknown }, subagent = false): void {
		// A subagent's own tools are listed themselves; the call that waits for it runs nothing.
		if (call.toolName === "task") return;
		const command = call.toolName === "bash" ? (call.args as { command?: unknown } | undefined)?.command : undefined;
		steps.set(`${sessionId}\n${call.toolCallId}`, { sessionId, toolCallId: call.toolCallId, subagent, ...(typeof command === "string" ? { command } : {}) });
	},
	end(sessionId: string, toolCallId: string): void {
		steps.delete(`${sessionId}\n${toolCallId}`);
	},
	/** The session's run is over, or the session is: nothing of it runs any more. */
	clear(sessionId: string): void {
		for (const [key, step] of steps) if (step.sessionId === sessionId) steps.delete(key);
	},
	/** The one shell command that runs right now. With anything beside it there's no telling whose sudo it is. */
	only(): (Step & { command: string }) | undefined {
		const [step] = steps.values();
		return steps.size === 1 && step?.command !== undefined ? { ...step, command: step.command } : undefined;
	},
};

/** The little of both agents' extension APIs that following their steps takes. */
interface StepEvents {
	on(event: string, handler: (event: never, ctx: never) => void): void;
}
interface StepContext {
	sessionManager: { getSessionId(): string };
	agent?: { kind?: string };
}

/** Keep {@link runningSteps} current from an agent's own events. */
export function followSteps(pi: unknown): void {
	const on = (event: string, handler: (event: { toolCallId: string; toolName: string; args: unknown }, sessionId: string, ctx: StepContext) => void) =>
		(pi as StepEvents).on(event, (value: never, ctx: never) => handler(value, (ctx as StepContext).sessionManager.getSessionId(), ctx as StepContext));
	on("tool_execution_start", (call, sessionId, ctx) => runningSteps.start(sessionId, call, ctx.agent?.kind === "sub"));
	on("tool_execution_end", (call, sessionId) => runningSteps.end(sessionId, call.toolCallId));
	for (const over of ["agent_end", "session_shutdown"]) on(over, (_event, sessionId) => runningSteps.clear(sessionId));
}

// ---------------------------------------------------------------------------------------------
// The window: one request per sudo

function publicKeyObject(publicKey: string): KeyObject | undefined {
	const bytes = Buffer.from(fromBase64(publicKey) ?? []);
	if (bytes.length !== 65 || bytes[0] !== 4) return undefined;
	try {
		return createPublicKey({ key: { kty: "EC", crv: "P-256", x: bytes.subarray(1, 33).toString("base64url"), y: bytes.subarray(33).toString("base64url") }, format: "jwk" });
	} catch {
		return undefined;
	}
}

/** The answer to a sudo request: `deny` from any paired device, `approve` only with the asked key's signature. */
export function sudoQuestion(ask: SudoAsk): Question {
	const message = Buffer.from(ask.message, "base64");
	const refuse = (why: string): AnswerCheck => ({ ok: false, errors: { choice: why } });
	return {
		schema: { context: [], fields: [], cards: [] },
		defaults: {},
		fingerprint: createHash("sha256").update(message).digest("hex"),
		check(raw, device) {
			const { choice, signature } = (raw && typeof raw === "object" ? raw : {}) as { choice?: unknown; signature?: unknown };
			if (choice === "deny") return { ok: true, data: { choice } };
			if (choice !== "approve") return refuse("Pick approve or deny");
			const key = device?.sudo?.key;
			if (!key || sudoKeyId(key) !== ask.keyId) return refuse("Sudo doesn't accept this device's key");
			const bytes = typeof signature === "string" ? fromBase64(signature) : undefined;
			const publicKey = publicKeyObject(key);
			// Sudo checks this again for itself. Checking here keeps the request open when a signature is off.
			if (!publicKey || bytes?.length !== 64 || !verifySignature("sha256", message, { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes)) {
				return refuse("The signature doesn't match");
			}
			return { ok: true, data: { choice, signature: signature as string } };
		},
	};
}

export type SudoOutcome = "approved" | "denied" | "expired" | "withdrawn";

export interface SudoResult {
	outcome: SudoOutcome;
	/** Who answered, when somebody did. */
	device?: PairedDevice;
	sessionId: string;
	project: string;
}

/** Puts this window's sudos in its request book, one at a time. */
export class SudoDesk {
	/** Hears how each request ended, for the terminal and the log. */
	onResult?: (result: SudoResult) => void;
	private current?: { requestId: string; withdraw: () => void };
	private denials = 0;
	private pausedUntil = 0;

	constructor(
		private readonly book: RequestBook,
		/** The session this window lists on devices. */
		private readonly session: () => { sessionId: string; project: string } | undefined,
		private readonly now: () => number = Date.now,
	) {}

	readonly ask: SudoWindow = (ask, reply) => {
		const now = this.now();
		const session = this.session();
		const message = readSudoMessage(Buffer.from(ask.message, "base64"));
		const left = message ? timeLeft(message, now) : 0;
		if (!session || !message || left === 0 || this.current || now < this.pausedUntil) {
			reply({ state: "no" });
			return () => {};
		}
		const { sessionId, project } = session;
		const step = runningSteps.only();
		const expiresAt = new Date(now + left).toISOString();
		const sudo: SudoPrompt = {
			message: ask.message,
			keyId: ask.keyId,
			expiresAt,
			...(step ? { step: step.command.slice(0, STEP_MAX), ...(step.command.length > STEP_MAX ? { stepTruncated: true } : {}) } : {}),
		};
		let over = false;
		const finish = (outcome: SudoOutcome, last: SudoReply, device?: PairedDevice) => {
			if (over) return;
			over = true;
			clearTimeout(timer);
			unsubscribe();
			this.current = undefined;
			if (outcome === "approved") this.denials = 0;
			else if (outcome === "denied" && ++this.denials >= DENIALS_BEFORE_PAUSE) {
				this.denials = 0;
				this.pausedUntil = this.now() + PAUSE_MS;
			}
			reply(last);
			this.onResult?.({ outcome, sessionId, project, ...(device ? { device } : {}) });
		};
		const answered = ({ data, device }: RemoteAnswer) =>
			data.choice === "approve" ? finish("approved", { state: "signed", signature: String(data.signature) }, device) : finish("denied", { state: "no" }, device);
		const request = this.book.publish(
			{ question: sudoQuestion(ask), sudo, toolCallId: step?.toolCallId ?? "", sessionId, project, subagent: step?.subagent ?? false, expiresAt },
			answered,
		);
		// Everything but an answer closes it in the book: time ran out, sudo left, the session ended.
		const unsubscribe = this.book.subscribe(changed => {
			if (changed.requestId !== request.requestId || changed.state === "open" || changed.state === "accepted") return;
			finish(changed.state === "expired" ? "expired" : "withdrawn", { state: "no" });
		});
		const timer = setTimeout(() => this.book.close(request.requestId, "expired"), left);
		timer.unref?.();
		const withdraw = () => this.book.close(request.requestId, "cancelled");
		this.current = { requestId: request.requestId, withdraw };
		reply({ state: "asking" });
		return withdraw;
	};

	/** The leader is gone, and the sudo's connection with it. */
	drop(): void {
		this.current?.withdraw();
	}
}
