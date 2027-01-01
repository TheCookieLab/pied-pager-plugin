/**
 * Push banners and the app badge. Two ways out:
 *
 * - With the owner's own APNs auth key (`/pager push setup`, for builds from source), straight from this
 *   computer to Apple Push Notification service. APNs takes HTTP/2 only, with a short ES256 JWT (the
 *   "provider token") signed by the `.p8` key.
 * - Otherwise through Pied Pager's push relay, with the credential the app got there. The relay holds
 *   the App Store app's key and checks the subscription. It gets only the badge and opaque ids, never
 *   the question, the project or this computer's name in a form it can read. For a device that sent a
 *   preview key, the banner's words ride along sealed (`./preview`), and the app's notification extension
 *   opens them. Without one, relayed banners say just that something waits, or that a session has an update.
 */
import { createHash, createPrivateKey, sign } from "node:crypto";
import * as http2 from "node:http2";
import { clipName, sealPreview } from "./preview";
import type { PendingRequest } from "./protocol";
import type { SessionFinish } from "./sessions";
import type { ApnsCredentials, HostState, PairedDevice, PushRegistration } from "./state";
import { DEFAULT_TIMING } from "./timing";

export const APNS_ORIGINS = {
	production: "https://api.push.apple.com",
	development: "https://api.sandbox.push.apple.com",
} as const;

export type ApnsOrigins = Record<PushRegistration["environment"], string>;

/** Pied Pager's push relay. `PIED_PAGER_RELAY_URL` points elsewhere, e.g. at staging. */
export const DEFAULT_RELAY_URL = "https://relay.piedpager.com";

/** What the relay hands out: `ppr1.<id>.<secret>`. */
export const RELAY_CREDENTIAL = /^ppr1\.[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/;

/** APNs refuses tokens older than an hour and throttles ones refreshed more often than every 20 minutes. */
const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
/** A request this old when a leader first hears of it was republished after a leader change, not just asked. */
const FRESH_MS = 2 * 60 * 1000;
const ALERTED_MAX = 512;
/** A session that just paged with a question doesn't page again for finishing: the question matters more. */
const QUESTION_QUIET_MS = 5000;

export interface ApnsAlert {
	title: string;
	subtitle?: string;
	body: string;
}

export interface ApnsPayload {
	aps: {
		alert?: ApnsAlert;
		badge: number;
		sound?: string;
		"thread-id"?: string;
		category?: string;
	};
	/** What the app needs to open the question, or the session that finished, when the banner is tapped. */
	pp?: { requestId: string; hostId: string } | { sessionId: string; hostId: string };
}

export interface ApnsMessage {
	payload: ApnsPayload;
	/** A later push with the same id replaces this one on the device. At most 64 bytes. */
	collapseId?: string;
	/** True for banners; badge-only updates go at low priority. */
	urgent: boolean;
	/** The computer sending it. The relay keeps each computer's count and sends the device their sum. */
	hostId?: string;
	/**
	 * The alert's words may go through the relay sealed, for a device that sent a preview key. False when
	 * `pushPreview` is off: the relay's own words are all that device sees then.
	 */
	preview?: boolean;
}

export type PushResult = { ok: true } | { ok: false; status: number; reason: string };

export interface PushSender {
	send(target: PushRegistration, message: ApnsMessage): Promise<PushResult>;
	close(): void;
}

function base64url(data: string | Buffer): string {
	return Buffer.from(data).toString("base64url");
}

/** Check a `.p8` file before storing it: APNs keys are P-256 private keys in PKCS #8 PEM. */
export function checkApnsKey(pem: string): string | undefined {
	try {
		const key = createPrivateKey(pem);
		if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
			return "That file isn't an APNs key (it should be a P-256 key from Apple's Keys page).";
		}
		return undefined;
	} catch {
		return "That file isn't a readable .p8 key.";
	}
}

/** The ES256 JWT APNs wants in `authorization: bearer …`. */
export function providerToken(credentials: ApnsCredentials, now = Date.now()): string {
	const header = base64url(JSON.stringify({ alg: "ES256", kid: credentials.keyId }));
	const claims = base64url(JSON.stringify({ iss: credentials.teamId, iat: Math.floor(now / 1000) }));
	const signature = sign("sha256", Buffer.from(`${header}.${claims}`), {
		key: createPrivateKey(credentials.privateKey),
		dsaEncoding: "ieee-p1363",
	});
	return `${header}.${claims}.${base64url(signature)}`;
}

/** Talks HTTP/2 to APNs, one connection per environment, reused across sends. */
export class ApnsClient implements PushSender {
	private readonly sessions = new Map<string, http2.ClientHttp2Session>();
	private token?: { value: string; at: number };

	constructor(
		readonly credentials: ApnsCredentials,
		private readonly origins: ApnsOrigins = APNS_ORIGINS,
		private readonly now: () => number = Date.now,
	) {}

	async send(target: PushRegistration, message: ApnsMessage): Promise<PushResult> {
		const result = await this.post(target, message);
		if (!result.ok && result.status === 403 && result.reason === "ExpiredProviderToken") {
			this.token = undefined;
			return this.post(target, message);
		}
		return result;
	}

	close(): void {
		for (const session of this.sessions.values()) session.close();
		this.sessions.clear();
	}

	private bearer(): string {
		const now = this.now();
		if (!this.token || now - this.token.at > PROVIDER_TOKEN_TTL_MS) {
			this.token = { value: providerToken(this.credentials, now), at: now };
		}
		return this.token.value;
	}

	private session(origin: string): http2.ClientHttp2Session {
		const existing = this.sessions.get(origin);
		if (existing && !existing.closed && !existing.destroyed) return existing;
		const session = http2.connect(origin);
		const forget = () => {
			if (this.sessions.get(origin) === session) this.sessions.delete(origin);
		};
		session.on("error", forget);
		session.on("goaway", forget);
		session.on("close", forget);
		// An idle connection must not keep the agent from exiting.
		session.unref?.();
		this.sessions.set(origin, session);
		return session;
	}

	private post(target: PushRegistration, message: ApnsMessage): Promise<PushResult> {
		return new Promise(resolve => {
			let settled = false;
			const finish = (result: PushResult) => {
				if (settled) return;
				settled = true;
				resolve(result);
			};
			let stream: http2.ClientHttp2Stream;
			try {
				const headers: http2.OutgoingHttpHeaders = {
					":method": "POST",
					":path": `/3/device/${target.token}`,
					authorization: `bearer ${this.bearer()}`,
					"apns-topic": target.topic,
					"apns-push-type": "alert",
					"apns-priority": message.urgent ? "10" : "5",
				};
				if (message.collapseId) headers["apns-collapse-id"] = message.collapseId;
				stream = this.session(this.origins[target.environment]).request(headers);
			} catch (error) {
				finish({ ok: false, status: 0, reason: error instanceof Error ? error.message : String(error) });
				return;
			}
			let status = 0;
			let body = "";
			stream.setEncoding("utf8");
			stream.on("response", headers => (status = Number(headers[":status"])));
			stream.on("data", chunk => (body += chunk));
			stream.on("end", () => {
				if (status === 200) return finish({ ok: true });
				let reason = "Unknown";
				try {
					reason = (JSON.parse(body) as { reason?: string }).reason ?? reason;
				} catch {}
				finish({ ok: false, status, reason });
			});
			stream.on("error", error => finish({ ok: false, status: 0, reason: error.message }));
			stream.setTimeout(SEND_TIMEOUT_MS, () => {
				stream.close(http2.constants.NGHTTP2_CANCEL);
				finish({ ok: false, status: 0, reason: "Timeout" });
			});
			stream.end(JSON.stringify(message.payload));
		});
	}
}

/** The device uninstalled the app, turned notifications off, or the token belongs elsewhere: stop using it. */
export function isDeadToken(result: PushResult): boolean {
	return !result.ok && (result.status === 410 || (result.status === 400 && ["BadDeviceToken", "DeviceTokenNotForTopic"].includes(result.reason)));
}

/** The relay no longer knows the device's credential. The app registers again and sends a new one. */
export function isStaleRelayCredential(result: PushResult): boolean {
	return !result.ok && result.status === 401 && result.reason === "unknown_credential";
}

/** A short opaque stand-in, so the relay can group banners, and the app open a session, without the relay learning its id. */
function opaque(text: string): string {
	return createHash("sha256").update(text).digest("base64url").slice(0, 22);
}

/**
 * The relay's push request for a message: only its kind, the badge and opaque ids. With the device's
 * `previewKey`, the alert's words are added sealed, which the relay passes on without being able to read.
 */
export function relayRequest(message: ApnsMessage, previewKey?: string): Record<string, unknown> {
	const request = plainRelayRequest(message);
	const { alert } = message.payload.aps;
	const { kind, hostId } = request;
	if (!previewKey || !message.preview || !alert || typeof hostId !== "string" || (kind !== "question" && kind !== "finished" && kind !== "test")) return request;
	const id = kind === "question" ? (request.requestId as string) : kind === "finished" ? (request.sessionRef as string) : "";
	const preview = sealPreview(alert, previewKey, { hostId, kind, id });
	return preview ? { ...request, preview } : request;
}

function plainRelayRequest(message: ApnsMessage): Record<string, unknown> {
	const { aps, pp } = message.payload;
	// Each computer knows only its own open questions, so the relay adds the counts up per computer.
	// `sumBadges` tells the relay this plugin names itself on badge-only pushes too, so its counts can be summed.
	const host = message.hostId ? { hostId: message.hostId, sumBadges: true } : pp?.hostId ? { hostId: pp.hostId } : {};
	if (!aps.alert) return { kind: "badge", badge: aps.badge, ...host };
	if (!pp) return { kind: "test", badge: aps.badge, ...host };
	const thread = aps["thread-id"];
	if ("sessionId" in pp) {
		const sessionRef = opaque(pp.sessionId);
		return { kind: "finished", badge: aps.badge, ...host, sessionRef, threadId: sessionRef };
	}
	return {
		kind: "question",
		badge: aps.badge,
		requestId: pp.requestId,
		...host,
		...(thread ? { threadId: opaque(thread) } : {}),
	};
}

/** Sends through Pied Pager's push relay, with the credential each device registered. */
export class RelayClient implements PushSender {
	constructor(
		readonly baseUrl: string = process.env.PIED_PAGER_RELAY_URL || DEFAULT_RELAY_URL,
		private readonly fetcher: typeof fetch = fetch,
	) {}

	async send(target: PushRegistration, message: ApnsMessage): Promise<PushResult> {
		if (!target.relay) return { ok: false, status: 0, reason: "NoRelayCredential" };
		try {
			const res = await this.fetcher(`${this.baseUrl.replace(/\/$/, "")}/v1/pushes`, {
				method: "POST",
				headers: { authorization: `Bearer ${target.relay}`, "content-type": "application/json" },
				body: JSON.stringify(relayRequest(message, target.previewKey)),
				signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
			});
			if (res.ok) return { ok: true };
			let reason = "Unknown";
			try {
				const body = (await res.json()) as { error?: string; reason?: string };
				// Apple's own reason when the relay passes one on, else the relay's error code.
				reason = body.reason ?? body.error ?? reason;
			} catch {}
			return { ok: false, status: res.status, reason };
		} catch (error) {
			return { ok: false, status: 0, reason: error instanceof Error ? error.message : String(error) };
		}
	}

	close(): void {}
}

/** What a failed push means, in words someone at the terminal can act on. */
export function describeFailure(result: Exclude<PushResult, { ok: true }>): string {
	switch (result.reason) {
		case "subscription_required":
			return "Banners while the app is closed come with Pied Pager Plus. Subscribe in the app on your iPhone and they start right away.";
		case "unknown_credential":
		case "NoRelayCredential":
			return "The push relay forgot this device. Open Pied Pager on it once and it signs up again.";
		case "device_gone":
			return "That device stopped taking banners (the app was removed or notifications turned off).";
		case "slow_down":
			return "That's a lot of pages at once, so the relay is taking a short breather. Banners resume on their own.";
		case "not_configured":
		case "internal":
			return "Pied Pager's push relay is having a moment. Banners resume once it's back.";
		case "InvalidProviderToken":
		case "MissingProviderToken":
			return "Apple didn't accept the APNs key. Double-check the Team ID and Key ID, then run /pager push setup again.";
		case "TopicDisallowed":
			return "That APNs key can't send for Pied Pager. Make sure it comes from the same Apple Developer team that signs the app.";
		case "BadDeviceToken":
		case "DeviceTokenNotForTopic":
		case "Unregistered":
			return "A device's push address went stale. Open Pied Pager on it once and it signs up again.";
		case "TooManyProviderTokenUpdates":
		case "TooManyRequests":
			return "Apple asked Pied Pager to slow down for a bit. Banners resume on their own.";
		default:
			return result.status === 0 ? `Couldn't reach Apple's push service (${result.reason}). Is this computer online?` : `Apple turned the banner down: ${result.reason} (HTTP ${result.status}).`;
	}
}

// ---------------------------------------------------------------------------------------------
// What the banners say

const TITLES = [
	(project: string) => `📟 Beep beep! ${project} needs you`,
	(project: string) => `🎶 ${project} is playing your tune`,
	(project: string) => `🪈 The piper calls from ${project}`,
	(project: string) => `🙋 ${project} has a question`,
	(project: string) => `✨ ${project} could use your call`,
];

const BODY_MAX = 178;

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max = BODY_MAX): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** A steady pick per request, so a resent banner keeps its title. */
function pickFor(requestId: string, count: number): number {
	let hash = 0;
	for (const char of requestId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % count;
}

/** The banner for a new question. With `preview` off it says only that a question is waiting. */
export function questionAlert(request: PendingRequest, preview: boolean, pick = pickFor(request.requestId, TITLES.length)): ApnsAlert {
	// The practice question's words are Pied Pager's own, so there is nothing of the user's to hold back.
	if (request.practice)
		return {
			title: "🍵 A practice question for you",
			subtitle: `From /pager try on ${clipName(request.origin.hostName)}`,
			body: `${headline(request.form)} Tap to answer. Your agent never sees this one.`,
		};
	const project = clipName(request.origin.project) || "Your agent";
	const title = TITLES[pick % TITLES.length]!(project);
	const subtitle = where(request);
	if (!preview) return { title, subtitle, body: "Something needs your call. Tap to answer from right here." };
	return { title, subtitle, body: headline(request.form) || "Tap to see what it's asking." };
}

/** Which computer a request's banner is from, and whether a helper agent asked. */
function where(request: PendingRequest): string {
	const hostName = clipName(request.origin.hostName);
	return request.origin.subagent ? `A helper agent on ${hostName}` : `On ${hostName}`;
}

/** The same one line the app's list shows for a form (`Wire.Form.headline`), so banner and card agree. */
function headline(form: PendingRequest["form"]): string {
	const { fields, cards } = form;
	const first = oneLine(fields[0]?.question ?? "");
	if (cards.length === 0 && fields.length === 1 && first) return clip(first);
	const intro = form.context.map(oneLine).find(Boolean);
	if (intro) return clip(intro);
	if (first) {
		const more = fields.length > 1 ? ` (+${fields.length - 1} more)` : "";
		return `${clip(first, BODY_MAX - more.length)}${more}`;
	}
	return cards.length > 0 ? `${cards.length} cards to sort` : "";
}

/**
 * The banner for one of the agent's own approval prompts. It may name the project and the tool; what the
 * tool is about to do (the command, the paths) is only ever read over the direct connection, in the app.
 */
export function approvalAlert(request: PendingRequest, preview: boolean): ApnsAlert {
	const project = clipName(request.origin.project) || "Your agent";
	const subtitle = where(request);
	const tool = oneLine(request.permission?.tool ?? "");
	const body = preview && tool ? clip(`It wants to use ${tool}. Tap to see exactly what, then make the call.`) : "Something needs your call. Tap to answer from right here.";
	return { title: `✋ ${project} is waiting for your OK`, subtitle, body };
}

/** The banner for a sudo. What it would run is read only in the app, over the direct connection. */
export function sudoAlert(request: PendingRequest): ApnsAlert {
	return {
		title: `🔐 ${clipName(request.origin.project) || "Your agent"} needs an admin OK`,
		subtitle: where(request),
		body: "Open it on your iPhone to see exactly what would run. It waits two minutes.",
	};
}

function alertFor(request: PendingRequest, preview: boolean): ApnsAlert {
	if (request.kind === "sudo") return sudoAlert(request);
	return request.kind === "permission" ? approvalAlert(request, preview) : questionAlert(request, preview);
}

export function questionMessage(request: PendingRequest, badge: number, preview: boolean): ApnsMessage {
	return {
		payload: {
			aps: {
				alert: alertFor(request, preview),
				badge,
				sound: "default",
				"thread-id": request.origin.sessionId,
				category: "PP_QUESTION",
			},
			pp: { requestId: request.requestId, hostId: request.origin.hostId },
		},
		collapseId: request.requestId,
		urgent: true,
		preview,
	};
}

/**
 * The banner for a run that finished. Ending isn't proof the work succeeded, so it never says "done". With
 * `preview` off it leaves out what the agent said.
 */
export function finishedMessage(finish: SessionFinish, host: { hostId: string; hostName: string }, badge: number, preview: boolean): ApnsMessage {
	const said = preview ? clip(oneLine(finish.said)) : "";
	return {
		payload: {
			aps: {
				alert: {
					title: `${clipName(finish.project) || "Your session"} has an update`,
					subtitle: `On ${clipName(host.hostName)}`,
					body: said || "Tap to see where it stands.",
				},
				badge,
				sound: "default",
				"thread-id": finish.sessionId,
			},
			pp: { sessionId: finish.sessionId, hostId: host.hostId },
		},
		// A session's later finish replaces its earlier one.
		collapseId: `fin-${opaque(finish.sessionId)}`,
		urgent: true,
		preview,
	};
}

export function testMessage(hostName: string, badge: number, preview = false): ApnsMessage {
	return {
		payload: {
			aps: {
				alert: {
					title: "🎵 Testing, testing… 1, 2, 3",
					subtitle: `From ${clipName(hostName)}`,
					body: "Pied Pager is piping hot. When your agent has a question, it lands right here.",
				},
				badge,
				sound: "default",
			},
		},
		urgent: true,
		preview,
	};
}

export function badgeMessage(badge: number): ApnsMessage {
	return { payload: { aps: { badge } }, urgent: false };
}

// ---------------------------------------------------------------------------------------------
// Who gets paged, and when

/** Makes the sender for this computer's own APNs key, or with no key, for the push relay. */
export type SenderFactory = (credentials: ApnsCredentials | undefined) => PushSender;

export const defaultSender: SenderFactory = credentials => (credentials ? new ApnsClient(credentials) : new RelayClient());

export interface DeliveryReport {
	device: string;
	result: PushResult;
}

/** How many requests of each kind are open. Every app shows questions; the other kinds only some do. */
export interface OpenCounts {
	questions: number;
	/** The agent's own approval prompts. */
	approvals: number;
	/** Sudos waiting for the iPhone. */
	sudo: number;
}

/** Whether the app on `device` said it shows requests of this kind when it registered for pushes. */
function showsKind(device: PairedDevice, kind: PendingRequest["kind"]): boolean {
	if (kind === undefined) return true;
	return (kind === "permission" ? device.push?.approvals : device.push?.sudo) === true;
}

function badgeFor(device: PairedDevice, open: OpenCounts): number {
	return open.questions + (showsKind(device, "permission") ? open.approvals : 0) + (showsKind(device, "sudo") ? open.sudo : 0);
}

/**
 * Runs in the process that leads the hub. A new question pages every device that registered for
 * pushes, with the badge set to the requests still open; when one closes, the badge follows quietly.
 * An approval prompt or a sudo pages, and counts for, only the devices whose app shows those.
 * A run that finished pages the devices that asked for finishes.
 */
export class PushNotifier {
	private sender?: { key: string; sender: PushSender };
	private readonly alerted = new Set<string>();
	/** When each session last paged with a question. */
	private readonly askedAt = new Map<string, number>();
	private badgeTimer?: ReturnType<typeof setTimeout>;
	/** The latest failure, for `/pager status`. Cleared by the next push that gets through. */
	lastError?: string;

	constructor(
		private readonly state: HostState,
		private readonly connect: SenderFactory = defaultSender,
		private readonly now: () => number = Date.now,
		private readonly badgeDebounceMs = DEFAULT_TIMING.badgeDebounceMs,
	) {}

	/** A request opened or changed. `isNew` when the hub had not seen it open before. */
	opened(request: PendingRequest, open: OpenCounts, isNew: boolean): void {
		if (!isNew || this.alerted.has(request.requestId)) return;
		// A leader that just took over hears every open request again; those were paged already.
		if (this.now() - Date.parse(request.createdAt) > FRESH_MS) return;
		this.alerted.add(request.requestId);
		if (this.alerted.size > ALERTED_MAX) this.alerted.delete(this.alerted.values().next().value!);
		this.askedAt.delete(request.origin.sessionId);
		this.askedAt.set(request.origin.sessionId, this.now());
		if (this.askedAt.size > ALERTED_MAX) this.askedAt.delete(this.askedAt.keys().next().value!);
		// A page carries the badge, so it stands in for a badge update that was still waiting out its burst.
		const badgeWaiting = this.badgeTimer !== undefined;
		clearTimeout(this.badgeTimer);
		this.badgeTimer = undefined;
		const preview = this.state.pushPreview();
		void this.deliver(device => {
			if (showsKind(device, request.kind)) return questionMessage(request, badgeFor(device, open), preview);
			// No page for a device that can't show the request, but the badge update it was owed still goes.
			return badgeWaiting ? badgeMessage(badgeFor(device, open)) : undefined;
		});
	}

	/** A run finished: page the devices that want finishes, unless the session only just paged with a question. */
	finished(finish: SessionFinish, open: OpenCounts): void {
		if (this.now() - (this.askedAt.get(finish.sessionId) ?? Number.NEGATIVE_INFINITY) < QUESTION_QUIET_MS) return;
		const { config } = this.state;
		void this.deliver(
			device => finishedMessage(finish, config, badgeFor(device, open), this.state.pushPreview()),
			this.state.devices().filter(device => device.push?.finished),
		);
	}

	/** An open request closed: settle the badge once a burst of closes is over. */
	closed(open: OpenCounts): void {
		clearTimeout(this.badgeTimer);
		this.badgeTimer = setTimeout(() => {
			this.badgeTimer = undefined;
			void this.deliver(device => badgeMessage(badgeFor(device, open)));
		}, this.badgeDebounceMs);
		this.badgeTimer.unref?.();
	}

	/** Page every registered device with a test banner. */
	test(open: OpenCounts): Promise<DeliveryReport[]> {
		return this.deliver(device => testMessage(this.state.config.hostName, badgeFor(device, open), this.state.pushPreview()));
	}

	/**
	 * Devices this computer just unpaired: through the relay, which adds up each computer's count, set this
	 * computer's share to zero, since nothing it says later reaches them. A computer's own key sets the badge
	 * outright, so there it's left alone rather than wiping the other computers' counts.
	 */
	async release(devices: PairedDevice[]): Promise<DeliveryReport[]> {
		if (this.state.apns()) return [];
		return this.deliver(() => badgeMessage(0), devices.filter(device => device.push?.relay));
	}

	stop(): void {
		clearTimeout(this.badgeTimer);
		this.sender?.sender.close();
		this.sender = undefined;
	}

	/** This computer's own key when it has one (builds from source), else the relay. */
	private currentSender(): { sender: PushSender; viaRelay: boolean } {
		const credentials = this.state.apns();
		const key = credentials ? `${credentials.teamId}:${credentials.keyId}:${credentials.privateKey}` : "relay";
		if (this.sender?.key !== key) {
			this.sender?.sender.close();
			this.sender = { key, sender: this.connect(credentials) };
		}
		return { sender: this.sender.sender, viaRelay: !credentials };
	}

	/** Send each registered device its message; `messageFor` leaves out a device by returning nothing. */
	private async deliver(messageFor: (device: PairedDevice) => ApnsMessage | undefined, to: PairedDevice[] = this.state.devices()): Promise<DeliveryReport[]> {
		const listening = to.filter(device => device.push);
		if (listening.length === 0) return [];
		const { sender, viaRelay } = this.currentSender();
		// Without a key of our own, only devices that registered with the relay can be paged.
		const reachable = viaRelay ? listening.filter(device => device.push!.relay) : listening;
		const pages = reachable.flatMap(device => {
			const message = messageFor(device);
			return message ? [{ device, message }] : [];
		});
		return Promise.all(
			pages.map(async ({ device, message }) => {
				const push = device.push!;
				const result = await sender.send(push, { ...message, hostId: this.state.config.hostId });
				if (result.ok) this.lastError = undefined;
				else {
					this.lastError = describeFailure(result);
					if (isDeadToken(result)) this.state.setPush(device.deviceId, undefined, push.token);
					else if (viaRelay && isStaleRelayCredential(result)) {
						const { relay: _stale, ...rest } = push;
						this.state.setPush(device.deviceId, rest, push.token, push.relay);
					}
				}
				return { device: device.name, result };
			}),
		);
	}
}
