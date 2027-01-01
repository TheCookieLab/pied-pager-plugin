/**
 * Pied Pager wire protocol, version 1.
 *
 * Everything a phone or watch sees of a host goes through these shapes. They mirror the Swift model in
 * `Shared/Model.swift` and the contract in plugin/docs/protocol.md; change all three together.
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

/** What picking a permission choice does: lets the call run, refuses it, or something else the agent offers. */
export type PermissionRole = "approve" | "deny" | "other";

/** One choice of the agent's own approval prompt. */
export interface PermissionChoice {
	/** What an answer names: `once`, `session`, `deny`, or `grant:<scope>[:always]`. */
	id: string;
	/** The choice's label, as the terminal prompt words it. */
	label: string;
	role: PermissionRole;
	/** True when the agent remembers the choice past this one call (for the session, a folder, or for good). */
	lasting: boolean;
}

/**
 * The agent's own approval prompt for one tool call (capability "approvals"), passed through as the
 * terminal shows it. Pied Pager adds no prompt, choice or text of its own.
 */
export interface PermissionPrompt {
	/** The tool's name, as the agent shows it. */
	tool: string;
	/** The prompt's heading, as shown in the terminal ("Allow tool: bash"). */
	title: string;
	/** The prompt's detail lines (the command, the path): at most 40 lines of 500 characters. */
	lines: string[];
	/** Lines or characters were cut to fit; the whole prompt is in the terminal. */
	truncated: boolean;
	/** Why the agent asks, when it says. */
	reason?: string;
	/** One per choice the terminal prompt offers. A device offers no other. */
	choices: PermissionChoice[];
}

export const PERMISSION_MAX_LINES = 40;
export const PERMISSION_MAX_LINE_CHARS = 500;

/**
 * A sudo on this computer waiting for a signature (capability "sudo"). Everything but `message` is the
 * plugin's word, which sudo doesn't take and a device shows as unverified.
 */
export interface SudoPrompt {
	/** base64 of the exact bytes the module inside sudo wrote and the device signs. The device shows what they say. */
	message: string;
	/** First 32 hex digits of sha256(sudo key): the one whose signature sudo accepts. */
	keyId: string;
	/** When the request closes by itself: at most two minutes after sudo asked, and just before sudo stops waiting. */
	expiresAt: string;
	/** The agent's shell command that is running, when there is exactly one: at most 4,000 characters. */
	step?: string;
	/** `step` was cut. */
	stepTruncated?: boolean;
}

export interface PendingRequest {
	/** Stable across revisions. UUIDv7. */
	requestId: string;
	revision: number;
	/** sha256 of the normalized form; equal fingerprints mean the same question. */
	fingerprint: string;
	toolCallId: string;
	origin: RequestOrigin;
	/**
	 * Absent for a question. `permission`: the agent's approval prompt for a tool call, in `permission`;
	 * `form` is then empty and the answer is `{"choice": "<id>"}`. Only devices that ask for approvals
	 * (`?approvals=1`) are sent these.
	 *
	 * `sudo`: a sudo waiting for the iPhone, in `sudo`; `form` is empty here too. The answer is
	 * `{"choice": "approve", "signature": "<base64>"}`, signed with the sudo key over `sudo.message`, or
	 * `{"choice": "deny"}`. Only devices that ask for it (`?sudo=1`) are sent these.
	 */
	kind?: "permission" | "sudo";
	permission?: PermissionPrompt;
	sudo?: SudoPrompt;
	/**
	 * True for the practice question `/pager try` sends: a question on the usual path that no agent asked and
	 * no agent reads. A device says so, and keeps it out of its history. Left out of every other request.
	 */
	practice?: true;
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
	/**
	 * `sessions` is there when the host has the `sessions` capability, `prompting` (this device's own grant)
	 * when it has `prompts`, `sudo` when it has `sudo` and the device asked with `?sudo=1`. `hostTime` is this
	 * computer's clock in milliseconds: a sudo's time limit goes by it, whatever the device's own clock says.
	 */
	| { type: "snapshot"; host: HostInfo; hostTime: number; requests: PendingRequest[]; sessions?: WireSession[]; prompting?: PromptingStatus; sudo?: SudoStatus }
	/** What the host can do changed (an agent that passes approvals through opened or closed). Only to devices that asked for approvals. */
	| { type: "host"; host: HostInfo }
	| { type: "request"; request: PendingRequest }
	| { type: "closed"; request: PendingRequest }
	/** A session was listed or changed (including ending). Status changes come at most every 2 seconds. */
	| { type: "session"; session: WireSession }
	/** A session left the list: its 30 days are up. */
	| { type: "session_closed"; sessionId: string }
	/** This device's grant to prompt changed (`/pager allow`, `/pager prompts off`, a new prompt key). */
	| { type: "prompting"; prompting: PromptingStatus }
	/** Whether this device can approve sudo changed (setup, `/pager sudo off`, a new sudo key). Only to devices that asked with `?sudo=1`. */
	| { type: "sudo"; sudo: SudoStatus }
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
	/**
	 * The folder it runs in, as {@link WireProject.projectId} names it, so a device can start another session in
	 * that very folder: two folders can share a name. Left out by a version that doesn't say.
	 */
	projectId?: string;
	state: SessionState;
	/**
	 * What it is doing, a few words from run events ("running tests"); "" unless working. Never a command.
	 * `compacting` while it compacts for a device ({@link COMPACTING_STATUS}), which isn't a run.
	 */
	status: string;
	/** When `state` last changed: a device shows "2 min" or "Finished 5 min ago" from it. */
	stateSince: string;
	/** Two plain sentences, at most 200 characters, on where it stands; "" until the first one. */
	summary: string;
	lastActivityAt: string;
	/** Prompts this session took. */
	turns: number;
	/**
	 * The session's own process can take a prompt from a device: it is running a version that can. A device
	 * also needs its own grant ({@link PromptingStatus}). Always false for an ended session.
	 */
	canPrompt: boolean;
	/** Prompts from devices waiting for the run to end. */
	queued: number;
	/** The task `/pager follow` is watching, or how the last one ended. Gone once a newer prompt starts. */
	follow?: WireFollow;
	/** Who started it, for a session a device started (capability `launch`). Left out for one started at the computer. */
	startedBy?: { kind: "device"; deviceName: string };
	/** The {@link LaunchReceipt.launchId} it came from, so the device that started it can open it. */
	launchId?: string;
	/** The model it runs on (capability `models`). Left out while it has none, and by a window that doesn't say. */
	model?: WireModel;
	/**
	 * Its thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, or "" when the agent doesn't
	 * say. Present, even when empty, exactly when the session's window lists and switches models; a window from
	 * before `models` leaves it out. An ended session keeps what it last ran on.
	 */
	thinking?: string;
	/**
	 * How the last compaction a device asked for went (capability `compact`). While one runs, `state` is
	 * `working` and `status` is `compacting`. Left out until a device has asked for one.
	 */
	compaction?: WireCompaction;
}

/** How a compaction a device asked for ended, and when. */
export interface WireCompaction {
	/**
	 * `compacted`: the agent summarised what came before. `nothing`: it found nothing to compact, so nothing
	 * changed. `cancelled`: someone stopped it. `failed`: the agent couldn't.
	 */
	outcome: "compacted" | "nothing" | "cancelled" | "failed";
	at: string;
}

/** A model a session can run on, as its agent names it. */
export interface WireModel {
	/** The agent's id for who serves it (`anthropic`, `openai`). */
	provider: string;
	id: string;
	/** What the agent calls it, at most 80 characters. */
	name: string;
}

/**
 * `following` until the run settles, then how the checks stood on the files as they were left: every one
 * `passed`, one `failed`, or neither (`unconfirmed`).
 */
export type FollowState = "following" | "passed" | "failed" | "unconfirmed";

/** Why something is unconfirmed. */
export type FollowReason =
	/** It never ran in a form that counts. */
	| "not_run"
	/** Files changed after the last result. */
	| "outdated"
	/** Files changed while it ran. */
	| "changed_during"
	| "timed_out"
	/** It was cut off, or what came back wasn't a result. */
	| "interrupted"
	/** The files couldn't be compared. */
	| "compare_failed"
	/** The agent never said what the task has to show. */
	| "no_plan"
	/** It is about the remote, and not all of the work is there. */
	| "unpushed"
	/** It still runs elsewhere, as CI does. */
	| "pending"
	/** Everything left needs something from the user. */
	| "blocked"
	/** Someone stopped the run. */
	| "stopped"
	| "window_closed";

export type FollowStep = "answered" | "changed" | "checked" | "reminded" | "rechecked";

/** One thing the task has to show, in the agent's words. */
export interface WireOutcome {
	/** At most 120 characters. */
	title: string;
	state: "open" | "running" | "passed" | "failed" | "blocked";
	/** Only with `open`. */
	reason?: FollowReason;
	/** Only with `blocked`: the least the user would have to do, at most 200 characters. */
	needs?: string;
}

/**
 * What Follow through tells a device. Never a command, a folder, an exit code, a job id or a fingerprint.
 * A device that meets a state or reason it doesn't know shows it as unconfirmed.
 */
export interface WireFollow {
	followId: string;
	state: FollowState;
	/** Only with `unconfirmed`. Left out when every check passed but the agent never took up the user's last answer. */
	reason?: FollowReason;
	/** The latest position of each thing that happened, in order. */
	steps: FollowStep[];
	/** The last check started after the last accepted answer. */
	afterAnswer: boolean;
	/** When `state` was set. */
	at: string;
	/** What the task has to show; empty until the agent lists it. Computers before 0.9.0 leave it out: they follow `npm test` alone. */
	outcomes?: WireOutcome[];
	/** How many times the agent was sent back to work. */
	continued?: number;
	/** Why it wasn't sent back again: nothing new was left to try, or the extra turns ran out. */
	ending?: "stalled" | "budget";
}

/** Who sent a turn's prompt. */
export type TurnFrom = { kind: "local" } | { kind: "device"; deviceName: string };

/** One prompt and what came of it, with tool work folded into counts. */
export interface WireTurn {
	/** Stable: the id of the session entry that holds the prompt. */
	turnId: string;
	/** At most 2,000 characters in a page of turns, 64,000 when the turn is asked for by itself. */
	prompt: string;
	from: TurnFrom;
	/** The agent's closing reply, at most 4,000 characters in a page (64,000 by itself); "" while it hasn't replied. */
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

/**
 * `GET /v1/sessions/{id}/turns/{turnId}` (capability "fullTurns"): one turn with its whole prompt and reply,
 * for a device that was shown a cut one. Only the window running the session can answer.
 */
export interface TurnResponse {
	sessionId: string;
	turn: WireTurn;
}

export interface HostInfo {
	protocol: number;
	hostId: string;
	hostName: string;
	/** base64 x9.63 (uncompressed) P-256 public key the host signs responses with. */
	hostPublicKey: string;
	/**
	 * True while an agent on this computer passes its own approval prompts through to devices (capability
	 * `approvals`): today Oh My Pi 19.4.3 or newer. False on hosts where approvals stay on the computer.
	 */
	remoteApprovals: boolean;
	/**
	 * What this host can do beyond questions: `sessions` (the session list and turns), `prompts` (devices
	 * allowed at the computer can send prompts), `follow` (sessions may carry `follow`, and it takes `POST /v1/plus`),
	 * `previews` (`POST /v1/push-token` takes a `previewKey`), `fullTurns` (a cut turn can be asked for whole),
	 * `launch` (it lists projects and a device allowed to prompt can start and end sessions), `models` (sessions
	 * say which model they run on, and a device allowed to prompt can switch it), `approvals` (exactly when
	 * `remoteApprovals` is true), `sudo` (a Mac that can be set up for Remote Sudo). Older hosts leave it out, so a
	 * device hides what they lack.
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
	/**
	 * All 64 hex digits of the same hash (QR parameter `fpf`). Newer devices check this one; older ones only
	 * know `fp`. Pairing is what a later grant to prompt rests on, so it deserves the full hash.
	 */
	keyHash?: string;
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
	/** This app shows approval prompts, so page it for those too. Older apps leave it out. */
	approvals?: boolean;
	/** This app approves sudo, so page it for that too. Apps without it, or without Plus, leave it out. */
	sudo?: boolean;
	/** Also page this device when a run finishes. Left out means no: the app is too old to open that banner. */
	finished?: boolean;
	/**
	 * Capability "previews": base64 of 32 random bytes the device made for this pairing. With it, banners sent
	 * through the relay carry their words sealed for this device. Left out, the computer forgets any key it held.
	 */
	previewKey?: string;
}

export interface PushTokenResponse {
	registered: boolean;
	/** True when this computer can page the device: with its own APNs key, or through the relay. */
	hostReady: boolean;
	/** How banners will go out: this computer's own key, Pied Pager's relay, or not at all yet. */
	via?: "key" | "relay" | null;
}

/**
 * `POST /v1/plus` body (capability "follow"): until when Plus is live on this device, or null without it. Sent
 * on connecting and whenever it changes. The computer keeps it to know whether `/pager follow` may start.
 */
export interface PlusRequest {
	until: string | null;
}

export interface PlusResponse {
	until: string | null;
}

// ---------------------------------------------------------------------------------------------
// Prompts (capability "prompts")
//
// A prompt has the full power of one typed at the keyboard, so it needs more than pairing: the computer
// allows each device by name (`/pager allow`), and each prompt carries a second signature from a key the
// device keeps behind Face ID. Pairing alone never lets a device prompt.

/** Whether this device may prompt this computer, and what is missing when it may not. */
export interface PromptingStatus {
	/** Prompts are on for this computer (`/pager prompts on`, or the first `/pager allow`). */
	on: boolean;
	/** This device was allowed at the computer (`/pager allow <device>`). */
	allowed: boolean;
	/** The computer holds this device's prompt key. */
	keyRegistered: boolean;
	/**
	 * What `/pager allow` calls this device on this computer: its name, with the start of its id after it
	 * (`iPhone (3f2a91c0)`) when another paired device shares the name. Hosts from before `/pager try` send none.
	 */
	label?: string;
}

/** `POST /v1/prompt-key` body: the key that signs this device's prompts, kept behind Face ID. */
export interface PromptKeyRequest {
	/** base64 x9.63 P-256 public key. */
	publicKey: string;
	/** Signature with that key over {@link promptKeySigningString}: proves the device holds it. */
	proof: string;
}

/** `followUp` waits for the run to end; `steer` (Interrupt now) reaches the agent at its next step. */
export type PromptDelivery = "followUp" | "steer";

/** `POST /v1/prompts` body. */
export interface PromptSubmission {
	sessionId: string;
	/** Plain text, 1 to {@link PROMPT_MAX} characters. Never expanded as a slash command or template. */
	text: string;
	deliverAs: PromptDelivery;
	/** Client-generated, unique per prompt. Retrying with the same key never sends it twice. */
	idempotencyKey: string;
	deviceId: string;
	/** When the device signed it, ms since 1970. Refused more than 5 minutes from the computer's clock. */
	issuedAt: number;
	/** base64 ECDSA P-256 SHA-256 (raw r||s) with the prompt key over {@link promptSigningString}. */
	signature: string;
}

/** `POST /v1/sessions/{id}/stop` body: end the run that is going, signed like a prompt. */
export interface StopSubmission {
	sessionId: string;
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	/** With the prompt key over {@link stopSigningString}. */
	signature: string;
}

export type PromptRejectReason =
	/** Prompts are off for this computer. */
	| "prompts_off"
	/** This device wasn't allowed at the computer, or its prompt key isn't registered. */
	| "device_not_allowed"
	/** The prompt key's signature didn't check out, or it was signed too long ago. */
	| "bad_signature"
	| "unknown_session"
	| "session_ended"
	/** The session's window runs a Pied Pager too old to take prompts. */
	| "not_supported"
	/** It asked a question: answer that first. */
	| "waiting_on_question"
	| "too_long"
	| "empty"
	| "rate_limited"
	/** The agent didn't take it (it was stopping, or hit a limit). */
	| "dropped";

export type PromptReceipt =
	/** `started` began a run; `queued` waits for the run that is going (or reaches it at its next step, for `steer`). */
	| { status: "started" | "queued"; sessionId: string; idempotencyKey: string; at: string }
	| { status: "rejected"; sessionId: string; idempotencyKey: string; reason: PromptRejectReason; retryAfterSeconds?: number };

export type StopReceipt =
	/** `stopped` ended a run; `idle` found nothing running. */
	| { status: "stopped" | "idle"; sessionId: string; at: string }
	| { status: "rejected"; sessionId: string; reason: PromptRejectReason };

/** Longest prompt a device may send, in characters (UTF-16 code units, as both sides count them). */
export const PROMPT_MAX = 8000;

// ---------------------------------------------------------------------------------------------
// Remote Sudo (capability "sudo")

/** `POST /v1/sudo-key` body: the key that signs sudo approvals, used only after a fresh Face ID. */
export interface SudoKeyRequest {
	/** base64 x9.63 P-256 public key. */
	publicKey: string;
	/** Signature with that key over {@link sudoKeySigningString}: proves the device holds it. */
	proof: string;
}

/** Where Remote Sudo stands for this device. */
export interface SudoStatus {
	/** The computer holds this device's sudo key. That alone approves nothing. */
	registered: boolean;
	/** Sudo on the computer accepts this device's key, and Remote Sudo is on. */
	on: boolean;
}

// ---------------------------------------------------------------------------------------------
// Starting sessions (capability "launch")
//
// A device allowed to prompt can start a session in a folder this computer has run one in before. Starting
// one is a prompt with a place to run, so it passes the same gate: prompts on, the device allowed, and the
// prompt key's signature. Folders are named by an id; their paths never leave the computer.

/** A folder a session ran in on this computer. */
export interface WireProject {
	/** The first 22 base64url characters of the SHA-256 of the folder's absolute path. */
	projectId: string;
	/** The folder's name, as sessions there show it. */
	name: string;
	/** The agents that have run there, the latest first. */
	agents: AgentKind[];
	lastAgent: AgentKind;
	lastUsedAt: string;
}

/** `GET /v1/projects`: folders still there, the latest used first. */
export interface ProjectsResponse {
	projects: WireProject[];
}

/** `POST /v1/sessions` body: start a session in a listed project with its first prompt. */
export interface LaunchSubmission {
	projectId: string;
	agent: AgentKind;
	/** The session's first prompt, under the rules of {@link PromptSubmission.text}. */
	text: string;
	/** Client-generated, unique per start. Retrying with the same key never starts a second session. */
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	/** With the prompt key over {@link launchSigningString}. */
	signature: string;
}

export type LaunchRejectReason =
	| "prompts_off"
	| "device_not_allowed"
	| "bad_signature"
	| "empty"
	| "too_long"
	| "rate_limited"
	/** No listed project has that id, or its folder is gone. */
	| "unknown_project"
	/** That agent's command isn't on this computer's `PATH`. */
	| "agent_unavailable"
	/** `tmux`, which holds a session nobody sits at, isn't installed. */
	| "no_terminal_host"
	/** Five sessions started from devices are still open. */
	| "too_many"
	/** It was started, but the new window never took its prompt. */
	| "failed";

export type LaunchReceipt =
	/** The window is opening. Its session is listed, with this `launchId`, once it takes the prompt. */
	| { status: "starting"; launchId: string; idempotencyKey: string; at: string }
	| { status: "rejected"; idempotencyKey: string; reason: LaunchRejectReason; retryAfterSeconds?: number };

/** `POST /v1/sessions/{id}/end` body: close a session a device started, signed like a stop. */
export interface EndSubmission {
	sessionId: string;
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	/** With the prompt key over {@link endSigningString}. */
	signature: string;
}

export type EndRejectReason =
	| "prompts_off"
	| "device_not_allowed"
	| "bad_signature"
	| "unknown_session"
	/** It was started at the computer: only a session a device started can be ended from one. */
	| "not_launched"
	/** Its window couldn't be closed. */
	| "failed";

export type EndReceipt = { status: "ended"; sessionId: string; at: string } | { status: "rejected"; sessionId: string; reason: EndRejectReason };

/** Sessions started from devices that may be open at once on one computer. */
export const LAUNCH_MAX = 5;

// ---------------------------------------------------------------------------------------------
// Models (capability "models")
//
// Any paired device can see which model a session runs on and which ones it could. Changing it alters what the
// next prompt runs on and what it costs, so it passes the prompt gate: prompts on, the device allowed, and the
// prompt key's signature.

/** The thinking levels a device can ask for. An agent offers the ones its model supports. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Models listed for one session, at most. */
export const MODELS_MAX = 200;

/** `GET /v1/sessions/{id}/models`: what the session runs on and what it could, from the window running it. */
export interface ModelsResponse {
	sessionId: string;
	/** Left out while the session has no model. */
	current?: WireModel;
	/** As {@link WireSession.thinking}. */
	thinking: string;
	/** The levels the current model offers, lowest first. One or none means there is nothing to pick. */
	thinkingLevels: string[];
	/** The models the user is signed in to, at most {@link MODELS_MAX}, the current provider's first. */
	models: WireModel[];
	/**
	 * Present exactly when the session's window can compact it for a device (capability `compact`). `percent`
	 * is how full the model's context window is, 0 to 100, left out while the agent can't say (before the first
	 * reply, or right after a compaction).
	 */
	context?: { percent?: number };
}

/** `POST /v1/sessions/{id}/model` body: switch the session's model, its thinking level, or both. */
export interface ModelSubmission {
	sessionId: string;
	/** Both "" to leave the model alone. */
	provider: string;
	modelId: string;
	/** One of {@link THINKING_LEVELS}, or "" to leave it alone. */
	thinking: string;
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	/** With the prompt key over {@link modelSigningString}. */
	signature: string;
}

export type ModelRejectReason =
	| "prompts_off"
	| "device_not_allowed"
	| "bad_signature"
	/** A change counts as a prompt against the device's rate. */
	| "rate_limited"
	| "unknown_session"
	| "session_ended"
	/** The session's window runs a Pied Pager from before `models`. */
	| "not_supported"
	/** The agent has no such model. */
	| "unknown_model"
	/** The user isn't signed in to that model's provider on the computer. */
	| "no_auth"
	| "failed";

export type ModelReceipt =
	/** It took effect, mid-run included: the agent's next step uses it. `model` and `thinking` are what the session has now. */
	| { status: "switched"; sessionId: string; model?: WireModel; thinking: string; at: string }
	| { status: "rejected"; sessionId: string; reason: ModelRejectReason; retryAfterSeconds?: number };

// ---------------------------------------------------------------------------------------------
// Compacting (capability "compact")
//
// A device allowed to prompt can have a resting session compact its context, as `/compact` does at the
// keyboard. The agent's model summarises the conversation so far, which costs a call, so it passes the prompt
// gate and counts against the same rate.

/** `POST /v1/sessions/{id}/compact` body: compact a resting session, signed like a stop. */
export interface CompactSubmission {
	sessionId: string;
	/** Client-generated, unique per ask. Retrying with the same key never compacts twice. */
	idempotencyKey: string;
	deviceId: string;
	issuedAt: number;
	/** With the prompt key over {@link compactSigningString}. */
	signature: string;
}

export type CompactRejectReason =
	| "prompts_off"
	| "device_not_allowed"
	| "bad_signature"
	/** A compaction counts as a prompt against the device's rate. */
	| "rate_limited"
	| "unknown_session"
	| "session_ended"
	/** The session's window runs a Pied Pager from before `compact`. */
	| "not_supported"
	/** It is working, waiting on a question, or compacting already: only a resting session compacts. */
	| "busy"
	/** The agent says there is nothing to compact: the conversation is short, or was just compacted. */
	| "nothing_to_compact"
	| "failed";

export type CompactReceipt =
	/**
	 * The agent started. The session reads `working` with the status `compacting` until it finishes, and then
	 * says how it went in {@link WireSession.compaction}, with a time at or after `at`.
	 */
	| { status: "compacting"; sessionId: string; at: string }
	| { status: "rejected"; sessionId: string; reason: CompactRejectReason; retryAfterSeconds?: number };

/** The status of a session while it compacts for a device. */
export const COMPACTING_STATUS = "compacting";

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

/** Proof that a device holds the prompt key it registers. */
export function promptKeySigningString(hostId: string, deviceId: string, publicKey: string): string {
	return `PP1-prompt-key\n${hostId}\n${deviceId}\n${publicKey}`;
}

/** Proof that a device holds the sudo key it registers. */
export function sudoKeySigningString(hostId: string, deviceId: string, publicKey: string): string {
	return `PP1-sudo-key\n${hostId}\n${deviceId}\n${publicKey}`;
}

/** What the prompt key signs: every field that matters, and the text by its hash. */
export function promptSigningString(
	submission: Pick<PromptSubmission, "sessionId" | "idempotencyKey" | "deviceId" | "deliverAs" | "issuedAt">,
	textSha256Hex: string,
): string {
	return `PP1-prompt\n${submission.sessionId}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.deliverAs}\n${submission.issuedAt}\n${textSha256Hex}`;
}

export function stopSigningString(submission: Pick<StopSubmission, "sessionId" | "idempotencyKey" | "deviceId" | "issuedAt">): string {
	return `PP1-stop\n${submission.sessionId}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.issuedAt}`;
}

/** What the prompt key signs to start a session: where, with which agent, and the first prompt by its hash. */
export function launchSigningString(
	submission: Pick<LaunchSubmission, "projectId" | "agent" | "idempotencyKey" | "deviceId" | "issuedAt">,
	textSha256Hex: string,
): string {
	return `PP1-launch\n${submission.projectId}\n${submission.agent}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.issuedAt}\n${textSha256Hex}`;
}

export function endSigningString(submission: Pick<EndSubmission, "sessionId" | "idempotencyKey" | "deviceId" | "issuedAt">): string {
	return `PP1-end\n${submission.sessionId}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.issuedAt}`;
}

/** What the prompt key signs to switch a session's model: the model and the thinking level asked for. */
export function modelSigningString(submission: Pick<ModelSubmission, "sessionId" | "idempotencyKey" | "deviceId" | "issuedAt" | "provider" | "modelId" | "thinking">): string {
	return `PP1-model\n${submission.sessionId}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.issuedAt}\n${submission.provider}\n${submission.modelId}\n${submission.thinking}`;
}

/** What the prompt key signs to compact a session. */
export function compactSigningString(submission: Pick<CompactSubmission, "sessionId" | "idempotencyKey" | "deviceId" | "issuedAt">): string {
	return `PP1-compact\n${submission.sessionId}\n${submission.idempotencyKey}\n${submission.deviceId}\n${submission.issuedAt}`;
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
