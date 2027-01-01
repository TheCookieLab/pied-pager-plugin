/**
 * The requests one agent process owns, and the rules that decide every answer to them.
 *
 * Each agent process (an Oh My Pi or Pi window) keeps its own book: it alone knows whether its `ask`
 * dialog is still open, so it alone accepts or rejects answers. The hub only relays (see `hub.ts`).
 */
import { sha256Hex, uuidv7, verify } from "./crypto";
import {
	type AcceptedBy,
	type AnswerSubmission,
	answerSigningString,
	type FormData,
	type PendingRequest,
	type PermissionPrompt,
	type Receipt,
	type RejectReason,
	type RequestState,
	type SudoPrompt,
} from "./protocol";
import type { AnswerCheck, Question } from "./question";
import type { PairedDevice } from "./state";

/** How long after a cancelled or interrupted ask a re-ask in the same session continues the same request. */
export const RELINK_WINDOW_MS = 15 * 60 * 1000;
/** How long accepted receipts are kept for idempotent retries. */
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
/** Closed requests kept for receipts and relinking. */
const CLOSED_KEEP = 64;

export interface PublishInput {
	question: Question;
	/** The agent's own approval prompt, when the request is one (see `permission.ts`) rather than a question. */
	permission?: PermissionPrompt;
	/** A sudo waiting for a signature, when the request is one (see `sudo.ts`). */
	sudo?: SudoPrompt;
	/** The practice question from `/pager try`: always a request of its own, like a permission prompt. */
	practice?: boolean;
	toolCallId: string;
	sessionId: string;
	project: string;
	subagent: boolean;
	expiresAt: string | null;
}

export interface RemoteAnswer {
	data: FormData;
	device: PairedDevice;
}

interface Entry {
	request: PendingRequest;
	question: Question;
	onRemote?: (answer: RemoteAnswer) => void;
	settle?: (answer: RemoteAnswer) => boolean;
}

export class RequestBook {
	private readonly entries = new Map<string, Entry>();
	private readonly receipts = new Map<string, { receipt: Receipt; at: number }>();
	private readonly listeners = new Set<(request: PendingRequest) => void>();

	constructor(
		private readonly host: { hostId: string; hostName: string },
		private readonly now: () => number = Date.now,
	) {}

	/** Called with a copy of a request every time it opens, changes or closes. */
	subscribe(listener: (request: PendingRequest) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(request: PendingRequest): void {
		const copy = structuredClone(request);
		for (const listener of this.listeners) listener(copy);
	}

	get(requestId: string): PendingRequest | undefined {
		const entry = this.entries.get(requestId);
		return entry && structuredClone(entry.request);
	}

	/** Closed requests a device may still retry against: retained closed entries and unexpired receipts. */
	closedIds(): string[] {
		this.prune();
		const ids = new Set<string>();
		for (const entry of this.entries.values()) if (entry.request.state !== "open") ids.add(entry.request.requestId);
		for (const { receipt } of this.receipts.values()) ids.add(receipt.requestId);
		return [...ids];
	}

	open(): PendingRequest[] {
		return [...this.entries.values()].filter(entry => entry.request.state === "open").map(entry => structuredClone(entry.request));
	}

	/**
	 * Open a request for an `ask` call. A re-ask shortly after the same session's previous ask was
	 * cancelled or interrupted continues that request: the same question keeps its revision (a draft
	 * on the phone still fits), a changed question gets the next revision.
	 *
	 * A permission prompt or a sudo is always a request of its own: an agent can hold several at once, beside
	 * a question, and each belongs to one tool call.
	 *
	 * `settle` is for a harness that has to take a device's answer itself: it runs before the answer is
	 * accepted, and returning false (the harness settled the prompt a moment ago) turns the answer away.
	 */
	publish(input: PublishInput, onRemote: (answer: RemoteAnswer) => void, settle?: (answer: RemoteAnswer) => boolean): PendingRequest {
		const now = this.now();
		const previous = input.permission || input.sudo || input.practice ? undefined : this.lastQuestionOfSession(input.sessionId);
		// One dialog per session at a time: a new ask replaces one still open.
		if (previous?.request.state === "open") this.close(previous.request.requestId, "superseded");
		const relink =
			previous &&
			previous.request.state === "cancelled" &&
			previous.request.closedAt !== undefined &&
			now - Date.parse(previous.request.closedAt) <= RELINK_WINDOW_MS;

		const origin = {
			hostId: this.host.hostId,
			hostName: this.host.hostName,
			sessionId: input.sessionId,
			project: input.project,
			subagent: input.subagent,
		};
		const fresh: PendingRequest = {
			requestId: relink ? previous.request.requestId : uuidv7(now),
			revision: relink ? previous.request.revision + (previous.request.fingerprint === input.question.fingerprint ? 0 : 1) : 1,
			fingerprint: input.question.fingerprint,
			toolCallId: input.toolCallId,
			origin,
			...(input.permission ? { kind: "permission" as const, permission: input.permission } : {}),
			...(input.sudo ? { kind: "sudo" as const, sudo: input.sudo } : {}),
			...(input.practice ? { practice: true as const } : {}),
			form: input.question.schema,
			defaults: input.question.defaults,
			createdAt: relink ? previous.request.createdAt : new Date(now).toISOString(),
			expiresAt: input.expiresAt,
			state: "open",
		};
		// Map order is insertion order; re-insert so the newest request of a session is last.
		this.entries.delete(fresh.requestId);
		this.entries.set(fresh.requestId, { request: fresh, question: input.question, onRemote, ...(settle ? { settle } : {}) });
		this.prune();
		this.emit(fresh);
		return structuredClone(fresh);
	}

	private lastQuestionOfSession(sessionId: string): Entry | undefined {
		let last: Entry | undefined;
		for (const entry of this.entries.values()) {
			if (entry.request.origin.sessionId === sessionId && entry.request.kind === undefined && !entry.request.practice) last = entry;
		}
		return last;
	}

	/** Close an open request. No effect on one that is already closed. */
	close(requestId: string, state: Exclude<RequestState, "open">, acceptedBy?: AcceptedBy): void {
		const entry = this.entries.get(requestId);
		if (!entry || entry.request.state !== "open") return;
		entry.request.state = state;
		entry.request.closedAt = new Date(this.now()).toISOString();
		if (acceptedBy) entry.request.acceptedBy = acceptedBy;
		entry.onRemote = undefined;
		entry.settle = undefined;
		this.emit(entry.request);
	}

	/** Close every open request of a session (it switched, branched or ended). */
	endSession(sessionId: string): void {
		for (const entry of this.entries.values()) {
			if (entry.request.origin.sessionId === sessionId) this.close(entry.request.requestId, "session_ended");
		}
	}

	endAll(): void {
		for (const entry of this.entries.values()) this.close(entry.request.requestId, "session_ended");
	}

	/**
	 * Decide one answer from a device. `device` is the paired device the hub authenticated, or undefined.
	 * The order matters: identity, retries, the request's state, its revision, then the answer itself.
	 */
	async submit(submission: AnswerSubmission, device: PairedDevice | undefined): Promise<Receipt> {
		const requestId = typeof submission?.requestId === "string" ? submission.requestId : "";
		const reject = (reason: RejectReason, extra: Partial<Extract<Receipt, { status: "rejected" }>> = {}): Receipt => ({
			status: "rejected",
			requestId,
			reason,
			...extra,
		});
		if (!device || submission.deviceId !== device.deviceId) return reject("unpaired_device");
		if (
			typeof submission.idempotencyKey !== "string" ||
			submission.idempotencyKey.length === 0 ||
			submission.idempotencyKey.length > 200 ||
			typeof submission.revision !== "number" ||
			typeof submission.dataJson !== "string" ||
			typeof submission.signature !== "string"
		) {
			return reject("invalid_answer", { errors: { "": "Malformed submission" } });
		}
		const signed = answerSigningString(submission, sha256Hex(submission.dataJson));
		if (!(await verify(device.publicKey, signed, submission.signature))) {
			return reject("invalid_answer", { errors: { "": "Signature does not match" } });
		}

		const receiptKey = `${device.deviceId}\n${submission.idempotencyKey}`;
		const replay = this.receipts.get(receiptKey);
		if (replay && replay.receipt.requestId === requestId) return replay.receipt;

		const entry = this.entries.get(requestId);
		if (!entry) return reject("unknown_request");
		const current = { revision: entry.request.revision, state: entry.request.state };
		if (entry.request.state !== "open") {
			const reason: RejectReason = entry.request.state === "accepted" ? "already_answered" : entry.request.state;
			return reject(reason, { current });
		}
		if (submission.revision !== entry.request.revision) return reject("stale_revision", { current });

		let raw: unknown;
		try {
			raw = JSON.parse(submission.dataJson);
		} catch {
			return reject("invalid_answer", { errors: { "": "Answer is not JSON" } });
		}
		const checked: AnswerCheck = entry.question.check(raw, device);
		if (!checked.ok) return reject("invalid_answer", { errors: checked.errors });

		// A prompt the harness settles itself has the last word: one it closed a moment ago takes no answer.
		if (entry.settle && !entry.settle({ data: checked.data, device })) return reject("already_answered");

		const acceptedBy: AcceptedBy = { kind: "device", deviceId: device.deviceId, deviceName: device.name };
		const onRemote = entry.onRemote;
		this.close(requestId, "accepted", acceptedBy);
		const receipt: Receipt = {
			status: "accepted",
			requestId,
			revision: entry.request.revision,
			acceptedAt: entry.request.closedAt!,
			acceptedBy,
		};
		this.receipts.set(receiptKey, { receipt, at: this.now() });
		onRemote?.({ data: checked.data, device });
		return receipt;
	}

	private prune(): void {
		const now = this.now();
		for (const [key, { at }] of this.receipts) if (now - at > RECEIPT_TTL_MS) this.receipts.delete(key);
		const closed = [...this.entries.values()].filter(entry => entry.request.state !== "open");
		for (const entry of closed.slice(0, Math.max(0, closed.length - CLOSED_KEEP))) this.entries.delete(entry.request.requestId);
	}
}
