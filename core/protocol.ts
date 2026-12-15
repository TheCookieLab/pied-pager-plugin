/**
 * Pied Pager wire protocol, version 1.
 *
 * Everything a phone or watch sees of a host goes through these shapes. They mirror the Swift model in
 * `Shared/Model.swift` and the contract in docs/omp-watch/protocol.md; change all three together.
 */

export const PROTOCOL_VERSION = 1;

/** Lifecycle of one request. Only `open` takes answers. */
export type RequestState = "open" | "accepted" | "superseded" | "expired" | "cancelled" | "session_ended";

/** One answer option of a choice field. `label` is plain text. */
export interface WireOption {
	value: string;
	label: string;
	checked: boolean;
	disabled: boolean;
}

/** A radio group, checkbox group or select. */
export interface WireChoiceField {
	kind: "choice";
	name: string;
	/** The question this field answers, plain text. */
	question: string;
	/** Text the form shows around this field (paragraphs, lists, code), blank-line separated; may be "". */
	context: string;
	/** True for checkbox groups and multi-selects: the answer is an array. */
	multi: boolean;
	/**
	 * From a `<select>`. A single select always has an option checked (the first enabled one when none is
	 * marked `selected`), so its checked option is not necessarily one the form recommends.
	 */
	select: boolean;
	/** A free-text "Other" answer is allowed (its text stands in for an option value). */
	other: boolean;
	required: boolean;
	options: WireOption[];
}

/** A one-line input or a textarea. */
export interface WireTextField {
	kind: "text";
	name: string;
	question: string;
	context: string;
	/** HTML input type (`text`, `number`, `email`, `url`, …) or `textarea`. */
	type: string;
	multiline: boolean;
	placeholder: string;
	/** Prefilled text. */
	value: string;
	required: boolean;
	min?: number;
	max?: number;
	pattern?: string;
	minLength?: number;
	maxLength?: number;
}

/** A yes/no swipe card. Its answer is `true` (yes), `false` (no) or absent (skipped). */
export interface WireCard {
	name: string;
	question: string;
	context: string;
	yes: string;
	no: string;
}

export type WireField = WireChoiceField | WireTextField;

/** The form an `ask` call shows, flattened to plain text for small screens. */
export interface FormSchema {
	/** Text not tied to one field (titles, intro paragraphs), in order. */
	context: string[];
	fields: WireField[];
	cards: WireCard[];
}

/** Submitted value of one control, exactly as the terminal dialog submits it. */
export type FormValue = string | number | boolean | string[];
export type FormData = Record<string, FormValue>;

/** Where a request comes from, for display. */
export interface RequestOrigin {
	hostId: string;
	hostName: string;
	sessionId: string;
	/** Short project label: the session's working-directory name. */
	project: string;
	/** True when a subagent (not the main session) asked. */
	subagent: boolean;
}

export interface PendingRequest {
	/** Stable across revisions. UUIDv7. */
	requestId: string;
	revision: number;
	/** sha256 of the normalized form; equal fingerprints mean the same question. */
	fingerprint: string;
	toolCallId: string;
	origin: RequestOrigin;
	form: FormSchema;
	/** What the form submits untouched (prefills, preselections, hidden inputs). */
	defaults: FormData;
	createdAt: string;
	/** When the terminal dialog will submit by itself (OMP's `ask.timeout`); null when it never does. */
	expiresAt: string | null;
	state: RequestState;
	/** Set once the request leaves `open`. */
	closedAt?: string;
	/** Set when state is `accepted`. */
	acceptedBy?: AcceptedBy;
}

export type AcceptedBy =
	| { kind: "device"; deviceId: string; deviceName: string }
	| { kind: "local"; hostName: string; timedOut: boolean };

/** What a device sends to answer one revision of a request. */
export interface AnswerSubmission {
	requestId: string;
	revision: number;
	/** Client-generated, unique per answer attempt. Retrying with the same key is safe. */
	idempotencyKey: string;
	deviceId: string;
	/**
	 * The whole form's {@link FormData} as JSON text, keyed by control name; hidden inputs may be omitted.
	 * Sent as text so the signature covers the exact bytes and no side has to canonicalize JSON.
	 */
	dataJson: string;
	/** base64 ECDSA P-256 SHA-256 (raw r||s) over {@link answerSigningString}. */
	signature: string;
}

export type RejectReason =
	| "already_answered"
	| "stale_revision"
	| "superseded"
	| "expired"
	| "cancelled"
	| "session_ended"
	| "unknown_request"
	| "unpaired_device"
	| "invalid_answer";

export type Receipt =
	| { status: "accepted"; requestId: string; revision: number; acceptedAt: string; acceptedBy: AcceptedBy }
	| {
			status: "rejected";
			requestId: string;
			reason: RejectReason;
			/** Per-field problems when reason is `invalid_answer`. */
			errors?: Record<string, string>;
			current?: { revision: number; state: RequestState };
	  };

/** Server-sent events on `GET /v1/events`. */
export type HostEvent =
	/** `sessions` is there when the host has the `sessions` capability. */
	| { type: "snapshot"; host: HostInfo; requests: PendingRequest[]; sessions?: WireSession[] }
	| { type: "request"; request: PendingRequest }
	| { type: "closed"; request: PendingRequest }
	/** A session was listed or changed (including ending). Status changes come at most every 2 seconds. */
	| { type: "session"; session: WireSession }
	/** A session left the list: its 30 days are up. */
	| { type: "session_closed"; sessionId: string }
	| { type: "revoked" };

// ---------------------------------------------------------------------------------------------
// Sessions (capability "sessions")

/**
 * `working`: a run is going. `waiting`: an open question holds it. `resting`: idle, ready for the next
 * prompt. `ended`: its window closed or moved to another session; kept 30 days and never prompted.
 */
export type SessionState = "working" | "waiting" | "resting" | "ended";

export type AgentKind = "omp" | "pi";

/** One session as a device lists it. */
export interface WireSession {
	sessionId: string;
	agent: AgentKind;
	/** At most 80 characters. */
	title: string;
	/** Short project label: the session's working-directory name. */
	project: string;
	state: SessionState;
	/** What it is doing, a few words from run events ("running tests"); "" unless working. Never a command. */
	status: string;
	/** When `state` last changed: a device shows "2 min" or "Finished 5 min ago" from it. */
	stateSince: string;
	/** Two plain sentences, at most 200 characters, on where it stands; "" until the first one. */
	summary: string;
	lastActivityAt: string;
	/** Prompts this session took. */
	turns: number;
	/** Always false until the prompting capability. */
	canPrompt: boolean;
	/** Prompts from devices waiting for the run to end. Always 0 until the prompting capability. */
	queued: number;
}

/** Who sent a turn's prompt. */
export type TurnFrom = { kind: "local" } | { kind: "device"; deviceName: string };

/** One prompt and what came of it, with tool work folded into counts. */
export interface WireTurn {
	/** Stable: the id of the session entry that holds the prompt. */
	turnId: string;
	/** At most 2,000 characters. */
	prompt: string;
	from: TurnFrom;
	/** The agent's closing reply, at most 4,000 characters; "" while it hasn't replied. */
	reply: string;
	tools: number;
	files: number;
	startedAt: string;
	endedAt: string;
	/** The prompt or the reply was cut. */
	truncated: boolean;
}

/** `GET /v1/sessions`. */
export interface SessionsResponse {
	host: HostInfo;
	sessions: WireSession[];
}

/** `GET /v1/sessions/{id}/turns[?before=turnId]`: ten turns, newest first. */
export interface TurnsResponse {
	sessionId: string;
	turns: WireTurn[];
	/** Older turns exist: ask again with `before` set to the last turn's id. */
	more: boolean;
}

export interface HostInfo {
	protocol: number;
	hostId: string;
	hostName: string;
	/** base64 x9.63 (uncompressed) P-256 public key the host signs responses with. */
	hostPublicKey: string;
	/** Always false in this version: tool approvals stay on the computer. */
	remoteApprovals: boolean;
	/**
	 * What this host can do beyond questions: `sessions` (the session list and turns). Older hosts leave it
	 * out, so a device hides what they lack.
	 */
	capabilities?: string[];
}

/** `POST /v1/pair` body. */
export interface PairRequest {
	code: string;
	deviceId: string;
	deviceName: string;
	/** base64 x9.63 (uncompressed) P-256 public key, e.g. CryptoKit `x963Representation`. */
	publicKey: string;
	/** Signature with that key over {@link pairSigningString}: proves the device holds it. */
	proof: string;
}

/** What the pairing QR code holds, as a `piedpager://pair?…` URL. */
export interface PairingOffer {
	hostId: string;
	hostName: string;
	/** Base URLs the device may try, best first. */
	urls: string[];
	code: string;
	/** First 16 hex digits of sha256(host public key): the device checks it against `/v1/pair`'s answer. */
	keyFingerprint: string;
	expiresAt: string;
}

/** `POST /v1/push-token` body: where this computer sends push banners for the signing device. */
export interface PushTokenRequest {
	/** The APNs device token, hex; "" turns pushes off for this device. */
	token: string;
	environment: "development" | "production";
	/** The app's bundle id. */
	topic: string;
	/** The device's push relay credential, when the app registered with the relay. */
	relay?: string;
}

export interface PushTokenResponse {
	registered: boolean;
	/** True when this computer can page the device: with its own APNs key, or through the relay. */
	hostReady: boolean;
	/** How banners will go out: this computer's own key, Pied Pager's relay, or not at all yet. */
	via?: "key" | "relay" | null;
}

// Signing strings. Each starts with a domain tag so a signature for one purpose never verifies another.

/** Every device HTTP request is signed over this (headers `X-PP-Device`, `X-PP-Time`, `X-PP-Signature`). */
export function requestSigningString(method: string, pathAndQuery: string, timeMs: number, bodySha256Hex: string): string {
	return `PP1-req\n${method.toUpperCase()}\n${pathAndQuery}\n${timeMs}\n${bodySha256Hex}`;
}

/** The host signs each response body (header `X-PP-Host-Signature`), bound to the request's time. */
export function responseSigningString(requestTimeMs: number, bodySha256Hex: string): string {
	return `PP1-res\n${requestTimeMs}\n${bodySha256Hex}`;
}

export function answerSigningString(
	submission: Pick<AnswerSubmission, "requestId" | "revision" | "idempotencyKey" | "deviceId">,
	dataJsonSha256Hex: string,
): string {
	return `PP1-answer\n${submission.requestId}\n${submission.revision}\n${submission.idempotencyKey}\n${submission.deviceId}\n${dataJsonSha256Hex}`;
}

export function pairSigningString(hostId: string, code: string, deviceId: string): string {
	return `PP1-pair\n${hostId}\n${code}\n${deviceId}`;
}

/** Deterministic JSON (sorted keys, no whitespace), for host-side fingerprints only. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const entries = Object.keys(value as Record<string, unknown>)
		.filter(key => (value as Record<string, unknown>)[key] !== undefined)
		.sort()
		.map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
	return `{${entries.join(",")}}`;
}
