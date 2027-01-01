/**
 * Prompts from devices (capability `prompts`). A prompt has the full power of one typed at the keyboard:
 * the agent can run any command as the user. So the leader lets one through only when prompts are on for
 * this computer, the device was allowed at the computer by name, and the prompt carries a fresh signature
 * from the device's second key, which its Secure Enclave uses only after Face ID. Then it goes to the process
 * running the session, which hands it to the agent as plain text and says so in the terminal.
 *
 * Every prompt that reaches a session, and every one refused here, is written to `audit.jsonl`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256Hex, verify } from "./crypto";
import {
	type AgentKind,
	type CompactReceipt,
	type CompactSubmission,
	compactSigningString,
	type EndSubmission,
	endSigningString,
	type LaunchReceipt,
	type LaunchSubmission,
	launchSigningString,
	type ModelReceipt,
	type ModelSubmission,
	modelSigningString,
	PROMPT_MAX,
	type PromptDelivery,
	type PromptingStatus,
	type PromptReceipt,
	type PromptRejectReason,
	type PromptSubmission,
	promptKeySigningString,
	promptSigningString,
	type StopSubmission,
	stopSigningString,
	THINKING_LEVELS,
} from "./protocol";
import { deviceLabel, type HostState, type PairedDevice } from "./state";

/** A prompt or stop signed further than this from the computer's clock is refused. */
export const PROMPT_FRESH_MS = 5 * 60 * 1000;
/** How long a prompt's idempotency key is remembered, so a retry never sends it twice. */
export const PROMPT_KEY_TTL_MS = 24 * 60 * 60 * 1000;
/** Per device, so a stolen key can't flood a session. */
export const PROMPTS_PER_MINUTE = 10;
export const PROMPTS_PER_HOUR = 60;
const REMEMBERED_MAX = 1000;
const KEY = /^[A-Za-z0-9_-]{8,128}$/;

/** What a device may do here right now. */
export function promptingStatus(state: HostState, device: PairedDevice): PromptingStatus {
	return {
		on: state.promptsOn(),
		allowed: device.prompts?.allowed === true,
		keyRegistered: typeof device.prompts?.key === "string",
		label: deviceLabel(device, state.devices()),
	};
}

/** The key in a key registration, when the device proved it holds it. `message` is what the proof signs. */
export async function provenKey(body: unknown, message: (publicKey: string) => string): Promise<string | undefined> {
	if (!body || typeof body !== "object") return undefined;
	const { publicKey, proof } = body as { publicKey?: unknown; proof?: unknown };
	if (typeof publicKey !== "string" || typeof proof !== "string") return undefined;
	return (await verify(publicKey, message(publicKey), proof)) ? publicKey : undefined;
}

/** A prompt key the device proved it holds, or undefined. */
export function checkPromptKey(hostId: string, deviceId: string, body: unknown): Promise<string | undefined> {
	return provenKey(body, publicKey => promptKeySigningString(hostId, deviceId, publicKey));
}

function isDelivery(value: unknown): value is PromptDelivery {
	return value === "followUp" || value === "steer";
}

/** The submission's fields have the right types (what they say is checked later). */
export function parsePrompt(value: unknown): PromptSubmission | undefined {
	if (!value || typeof value !== "object") return undefined;
	const s = value as Record<string, unknown>;
	if (
		typeof s.sessionId !== "string" ||
		s.sessionId.length === 0 ||
		s.sessionId.length > 200 ||
		typeof s.text !== "string" ||
		!isDelivery(s.deliverAs) ||
		typeof s.idempotencyKey !== "string" ||
		!KEY.test(s.idempotencyKey) ||
		typeof s.deviceId !== "string" ||
		typeof s.issuedAt !== "number" ||
		!Number.isFinite(s.issuedAt) ||
		typeof s.signature !== "string"
	) {
		return undefined;
	}
	return {
		sessionId: s.sessionId,
		text: s.text,
		deliverAs: s.deliverAs,
		idempotencyKey: s.idempotencyKey,
		deviceId: s.deviceId,
		issuedAt: s.issuedAt,
		signature: s.signature,
	};
}

/** The fields a stop and an end share. */
function parseSessionAction(value: unknown): StopSubmission | undefined {
	if (!value || typeof value !== "object") return undefined;
	const s = value as Record<string, unknown>;
	if (
		typeof s.sessionId !== "string" ||
		s.sessionId.length === 0 ||
		s.sessionId.length > 200 ||
		typeof s.idempotencyKey !== "string" ||
		!KEY.test(s.idempotencyKey) ||
		typeof s.deviceId !== "string" ||
		typeof s.issuedAt !== "number" ||
		!Number.isFinite(s.issuedAt) ||
		typeof s.signature !== "string"
	) {
		return undefined;
	}
	return { sessionId: s.sessionId, idempotencyKey: s.idempotencyKey, deviceId: s.deviceId, issuedAt: s.issuedAt, signature: s.signature };
}

export function parseStop(value: unknown): StopSubmission | undefined {
	return parseSessionAction(value);
}

export function parseEnd(value: unknown): EndSubmission | undefined {
	return parseSessionAction(value);
}

export function parseCompact(value: unknown): CompactSubmission | undefined {
	return parseSessionAction(value);
}

const PROJECT_ID = /^[A-Za-z0-9_-]{22}$/;

/** A request to start a session, with fields of the right types (what they say is checked later). */
export function parseLaunch(value: unknown): LaunchSubmission | undefined {
	if (!value || typeof value !== "object") return undefined;
	const s = value as Record<string, unknown>;
	if (
		typeof s.projectId !== "string" ||
		!PROJECT_ID.test(s.projectId) ||
		(s.agent !== "omp" && s.agent !== "pi") ||
		typeof s.text !== "string" ||
		typeof s.idempotencyKey !== "string" ||
		!KEY.test(s.idempotencyKey) ||
		typeof s.deviceId !== "string" ||
		typeof s.issuedAt !== "number" ||
		!Number.isFinite(s.issuedAt) ||
		typeof s.signature !== "string"
	) {
		return undefined;
	}
	return { projectId: s.projectId, agent: s.agent, text: s.text, idempotencyKey: s.idempotencyKey, deviceId: s.deviceId, issuedAt: s.issuedAt, signature: s.signature };
}

/** A provider or a model id: one line of printable text, so the string a device signs has one reading. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: keeping them out is the point.
const MODEL_FIELD = /^[^\u0000-\u001f\u007f-\u009f]{0,200}$/;

/** A request to switch a session's model, with fields of the right types (what they say is checked later). */
export function parseModel(value: unknown): ModelSubmission | undefined {
	const action = parseSessionAction(value);
	if (!action) return undefined;
	const { provider, modelId, thinking } = value as Record<string, unknown>;
	if (typeof provider !== "string" || typeof modelId !== "string" || typeof thinking !== "string") return undefined;
	if (!MODEL_FIELD.test(provider) || !MODEL_FIELD.test(modelId)) return undefined;
	// A model is named whole or not at all, and a request that changes nothing isn't one.
	if ((provider === "") !== (modelId === "")) return undefined;
	if (thinking !== "" && !(THINKING_LEVELS as readonly string[]).includes(thinking)) return undefined;
	if (provider === "" && thinking === "") return undefined;
	return { ...action, provider, modelId, thinking };
}

/** `R` is the receipt a retry gets back: a prompt's, or a start's. */
export type GateResult<T, R = PromptReceipt> = { ok: T } | { reason: PromptRejectReason; retryAfterSeconds?: number } | { replay: R };

/** What a signed text carries, whatever it asks for. */
interface SignedText {
	text: string;
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	signature: string;
}

/** Receipts of prompts, starts, model changes and compactions are kept apart, so one's key never answers another. */
type ReceiptKind = "prompt" | "launch" | "model" | "compact";

/** Why the gate turns a device away before looking at what it asks for. */
type GrantRefusal = "prompts_off" | "device_not_allowed" | "bad_signature";

/** What the gate says of an action that counts against the prompt rate. `R` is the receipt a retry gets back. */
type RatedResult<T, R> = { ok: T } | { reason: GrantRefusal | "rate_limited"; retryAfterSeconds?: number } | { replay: R };

/**
 * The leader's checks, in the order a person would want to hear about them: prompts off, this device not
 * allowed, a bad or stale signature, then the text itself, then the rate. A prompt to a session and a prompt
 * that starts one pass the same checks and share one rate. Receipts are kept a day, so a retry gets the same
 * receipt and the agent never hears a prompt twice.
 */
export class PromptGate {
	private readonly receipts = new Map<string, { receipt: unknown; at: number }>();
	private readonly sent = new Map<string, number[]>();

	constructor(
		private readonly state: HostState,
		private readonly now: () => number = Date.now,
	) {}

	checkPrompt(submission: PromptSubmission, device: PairedDevice): Promise<GateResult<PromptSubmission>> {
		return this.checkText<PromptSubmission, PromptReceipt>("prompt", submission, device, promptSigningString(submission, sha256Hex(submission.text)));
	}

	/** A request to start a session: a prompt with a place to run, so it passes a prompt's checks. */
	/**
	 * `kept` looks further than this gate's own memory for the receipt of a start under the same key: one an
	 * earlier leader took, which is on disk. It is asked only once the signature holds.
	 */
	checkLaunch(submission: LaunchSubmission, device: PairedDevice, kept?: () => LaunchReceipt | undefined): Promise<GateResult<LaunchSubmission, LaunchReceipt>> {
		return this.checkText<LaunchSubmission, LaunchReceipt>("launch", submission, device, launchSigningString(submission, sha256Hex(submission.text)), kept);
	}

	private async checkText<T extends SignedText, R>(kind: ReceiptKind, submission: T, device: PairedDevice, message: string, kept?: () => R | undefined): Promise<GateResult<T, R>> {
		const grant = await this.checkGrant(device, submission.deviceId, message, submission.signature);
		if (grant) return grant;
		const replay = this.replay<R>(kind, device.deviceId, submission.idempotencyKey) ?? kept?.();
		if (replay) return { replay };
		if (Math.abs(this.now() - submission.issuedAt) > PROMPT_FRESH_MS) return { reason: "bad_signature" };
		if (submission.text.trim().length === 0) return { reason: "empty" };
		if (submission.text.length > PROMPT_MAX) return { reason: "too_long" };
		const wait = this.retryAfter(device.deviceId);
		if (wait > 0) return { reason: "rate_limited", retryAfterSeconds: wait };
		return { ok: submission };
	}

	checkStop(submission: StopSubmission, device: PairedDevice): Promise<GateResult<StopSubmission>> {
		return this.checkAction(submission, device, stopSigningString(submission));
	}

	/** A request to close a session a device started. */
	checkEnd(submission: EndSubmission, device: PairedDevice): Promise<GateResult<EndSubmission>> {
		return this.checkAction(submission, device, endSigningString(submission));
	}

	private async checkAction<T extends Omit<SignedText, "text">>(submission: T, device: PairedDevice, message: string): Promise<GateResult<T>> {
		const grant = await this.checkGrant(device, submission.deviceId, message, submission.signature);
		if (grant) return grant;
		if (Math.abs(this.now() - submission.issuedAt) > PROMPT_FRESH_MS) return { reason: "bad_signature" };
		return { ok: submission };
	}

	/**
	 * A request to switch a session's model or thinking level. It changes what the next prompt runs on and what
	 * it costs, so it passes a prompt's checks and counts against the same rate.
	 */
	checkModel(submission: ModelSubmission, device: PairedDevice): Promise<RatedResult<ModelSubmission, ModelReceipt>> {
		return this.checkRated("model", submission, device, modelSigningString(submission));
	}

	/**
	 * A request to compact a session. The agent's model summarises the conversation, which costs a call, so it
	 * passes a prompt's checks and counts against the same rate.
	 */
	checkCompact(submission: CompactSubmission, device: PairedDevice): Promise<RatedResult<CompactSubmission, CompactReceipt>> {
		return this.checkRated("compact", submission, device, compactSigningString(submission));
	}

	private async checkRated<T extends Omit<SignedText, "text">, R>(kind: ReceiptKind, submission: T, device: PairedDevice, message: string): Promise<RatedResult<T, R>> {
		const grant = await this.checkGrant(device, submission.deviceId, message, submission.signature);
		if (grant) return grant;
		const replay = this.replay<R>(kind, device.deviceId, submission.idempotencyKey);
		if (replay) return { replay };
		if (Math.abs(this.now() - submission.issuedAt) > PROMPT_FRESH_MS) return { reason: "bad_signature" };
		const wait = this.retryAfter(device.deviceId);
		if (wait > 0) return { reason: "rate_limited", retryAfterSeconds: wait };
		return { ok: submission };
	}

	/** Keep a compaction's receipt for retries, once the agent started on it. */
	rememberCompact(deviceId: string, idempotencyKey: string, receipt: CompactReceipt): void {
		if (receipt.status === "compacting") this.keep("compact", deviceId, idempotencyKey, receipt);
	}

	/** Keep a model change's receipt for retries, once the session took it. */
	rememberModel(deviceId: string, idempotencyKey: string, receipt: ModelReceipt): void {
		if (receipt.status === "switched") this.keep("model", deviceId, idempotencyKey, receipt);
	}

	/** Count a prompt against the device's rate, once it is on its way to a session. */
	spend(deviceId: string): void {
		const times = this.recent(deviceId);
		times.push(this.now());
		this.sent.set(deviceId, times);
	}

	/** Keep a receipt for retries: only for prompts that reached a session. */
	remember(deviceId: string, receipt: PromptReceipt): void {
		if (receipt.status === "rejected" && receipt.reason !== "dropped") return;
		this.keep("prompt", deviceId, receipt.idempotencyKey, receipt);
	}

	/**
	 * Keep a start's receipt for retries. Called again when a start that was under way fails, so the retry
	 * that asks how it went hears that it didn't.
	 */
	rememberLaunch(deviceId: string, receipt: LaunchReceipt): void {
		this.keep("launch", deviceId, receipt.idempotencyKey, receipt);
	}

	private keep(kind: ReceiptKind, deviceId: string, idempotencyKey: string, receipt: unknown): void {
		const now = this.now();
		const id = `${kind}\n${deviceId}\n${idempotencyKey}`;
		this.receipts.delete(id);
		this.receipts.set(id, { receipt, at: now });
		for (const [key, entry] of this.receipts) {
			if (this.receipts.size <= REMEMBERED_MAX && now - entry.at <= PROMPT_KEY_TTL_MS) break;
			this.receipts.delete(key);
		}
	}

	private replay<R>(kind: ReceiptKind, deviceId: string, idempotencyKey: string): R | undefined {
		const entry = this.receipts.get(`${kind}\n${deviceId}\n${idempotencyKey}`);
		return entry && this.now() - entry.at <= PROMPT_KEY_TTL_MS ? (entry.receipt as R) : undefined;
	}

	private async checkGrant(device: PairedDevice, claimed: string, message: string, signature: string): Promise<{ reason: GrantRefusal } | undefined> {
		if (!this.state.promptsOn()) return { reason: "prompts_off" };
		const key = device.prompts?.key;
		if (device.prompts?.allowed !== true || !key) return { reason: "device_not_allowed" };
		// The body names the device too; it must be the one that signed the request.
		if (claimed !== device.deviceId || !(await verify(key, message, signature))) return { reason: "bad_signature" };
		return undefined;
	}

	private recent(deviceId: string): number[] {
		const now = this.now();
		return (this.sent.get(deviceId) ?? []).filter(at => now - at < 60 * 60 * 1000);
	}

	/** Seconds until the device may prompt again, 0 when it may now. */
	private retryAfter(deviceId: string): number {
		const now = this.now();
		const hour = this.recent(deviceId);
		const minute = hour.filter(at => now - at < 60 * 1000);
		let until = 0;
		if (minute.length >= PROMPTS_PER_MINUTE) until = Math.max(until, minute[minute.length - PROMPTS_PER_MINUTE]! + 60 * 1000);
		if (hour.length >= PROMPTS_PER_HOUR) until = Math.max(until, hour[hour.length - PROMPTS_PER_HOUR]! + 60 * 60 * 1000);
		return until > now ? Math.ceil((until - now) / 1000) : 0;
	}
}

// ---------------------------------------------------------------------------------------------
// The audit file

export interface AuditEntry {
	at: string;
	/**
	 * A `reminder` is Follow through's own, so it names no device. A `launch` started a session; an `end` closed
	 * one; a `model` switched its model or thinking level; a `compact` compacted its context.
	 */
	kind: "prompt" | "stop" | "approval" | "reminder" | "launch" | "end" | "model" | "compact" | "sudo";
	deviceId: string;
	device: string;
	/** "" for a `launch` that was refused, or whose window hasn't said which session it runs. */
	sessionId: string;
	/** The session's project folder, when the session was found. */
	project?: string;
	deliverAs?: PromptDelivery;
	/** For a `launch`: the agent it asked for. */
	agent?: AgentKind;
	/**
	 * `started`, `queued`, `stopped`, `idle`, `starting`, `ended`, `switched`, `compacted` (or `cancelled`), or why it
	 * was refused. For a sudo `approved`, `denied`, `expired` or `withdrawn`, the last two with no device; never the command.
	 */
	outcome: string;
	/** The prompt's text, for prompts that reached a session. */
	text?: string;
	chars?: number;
	/** For an approval answered from a device: the tool that asked. Never the command or what it touches. */
	tool?: string;
	/** For an approval: the label of the choice the device picked, as the agent's own prompt worded it. */
	choice?: string;
	/** For a `model`: the model asked for, as `provider/id`. Left out when only the thinking level was. */
	model?: string;
	/** For a `model`: the thinking level asked for. */
	thinking?: string;
}

const AUDIT_FILE = "audit.jsonl";
/** Past this size the oldest half goes. */
const AUDIT_MAX_BYTES = 1024 * 1024;

/** Add a line to `audit.jsonl`. Best effort: a full disk never stops a prompt. */
export function appendAudit(home: string, entry: AuditEntry): void {
	const file = path.join(home, AUDIT_FILE);
	try {
		// Prompts are the user's own words: for this user only.
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		if (fs.statSync(file).size > AUDIT_MAX_BYTES) {
			const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
			const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
			fs.writeFileSync(temp, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`, { mode: 0o600 });
			fs.renameSync(temp, file);
		}
	} catch {}
}

/** The newest `count` entries, newest first. */
export function readAudit(home: string, count: number): AuditEntry[] {
	let text: string;
	try {
		text = fs.readFileSync(path.join(home, AUDIT_FILE), "utf8");
	} catch {
		return [];
	}
	const entries: AuditEntry[] = [];
	const lines = text.split("\n").filter(Boolean);
	for (let index = lines.length - 1; index >= 0 && entries.length < count; index--) {
		try {
			entries.push(JSON.parse(lines[index]!) as AuditEntry);
		} catch {}
	}
	return entries;
}

/**
 * A prompt on one terminal line, short enough to read at a glance. Control characters go, so a prompt can't
 * move the cursor or recolour the terminal it is shown in.
 */
export function promptPreview(text: string, max = 80): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
	const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
