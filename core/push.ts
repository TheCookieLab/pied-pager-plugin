/**
 * Push banners and the app badge, sent straight from this computer to Apple Push Notification service
 * (APNs) with the owner's own auth key: there is no Pied Pager server in between.
 *
 * APNs takes HTTP/2 only, with a short ES256 JWT (the "provider token") signed by the `.p8` key.
 */
import { createPrivateKey, sign } from "node:crypto";
import * as http2 from "node:http2";
import type { PendingRequest } from "./protocol";
import type { ApnsCredentials, HostState, PushRegistration } from "./state";

export const APNS_ORIGINS = {
	production: "https://api.push.apple.com",
	development: "https://api.sandbox.push.apple.com",
} as const;

export type ApnsOrigins = Record<PushRegistration["environment"], string>;

/** APNs refuses tokens older than an hour and throttles ones refreshed more often than every 20 minutes. */
const PROVIDER_TOKEN_TTL_MS = 40 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
/** A request this old when a leader first hears of it was republished after a leader change, not just asked. */
const FRESH_MS = 2 * 60 * 1000;
const BADGE_DEBOUNCE_MS = 750;
const ALERTED_MAX = 512;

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
	/** What the app needs to open the question when the banner is tapped. */
	pp?: { requestId: string; hostId: string };
}

export interface ApnsMessage {
	payload: ApnsPayload;
	/** A later push with the same id replaces this one on the device. At most 64 bytes. */
	collapseId?: string;
	/** True for banners; badge-only updates go at low priority. */
	urgent: boolean;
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

/** What a failed push means, in words someone at the terminal can act on. */
export function describeFailure(result: Exclude<PushResult, { ok: true }>): string {
	switch (result.reason) {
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
	const project = request.origin.project || "Your agent";
	const title = TITLES[pick % TITLES.length]!(project);
	const subtitle = request.origin.subagent ? `A helper agent on ${request.origin.hostName}` : `On ${request.origin.hostName}`;
	if (!preview) return { title, subtitle, body: "Something needs your call. Tap to answer from right here." };
	return { title, subtitle, body: headline(request.form) || "Tap to see what it's asking." };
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

export function questionMessage(request: PendingRequest, badge: number, preview: boolean): ApnsMessage {
	return {
		payload: {
			aps: {
				alert: questionAlert(request, preview),
				badge,
				sound: "default",
				"thread-id": request.origin.sessionId,
				category: "PP_QUESTION",
			},
			pp: { requestId: request.requestId, hostId: request.origin.hostId },
		},
		collapseId: request.requestId,
		urgent: true,
	};
}

export function testMessage(hostName: string, badge: number): ApnsMessage {
	return {
		payload: {
			aps: {
				alert: {
					title: "🎵 Testing, testing… 1, 2, 3",
					subtitle: `From ${hostName}`,
					body: "Pied Pager is piping hot. When your agent has a question, it lands right here.",
				},
				badge,
				sound: "default",
			},
		},
		urgent: true,
	};
}

export function badgeMessage(badge: number): ApnsMessage {
	return { payload: { aps: { badge } }, urgent: false };
}

// ---------------------------------------------------------------------------------------------
// Who gets paged, and when

export type SenderFactory = (credentials: ApnsCredentials) => PushSender;

export interface DeliveryReport {
	device: string;
	result: PushResult;
}

/**
 * Runs in the process that leads the hub. A new question pages every device that registered for
 * pushes, with the badge set to the questions still open; when one closes, the badge follows quietly.
 */
export class PushNotifier {
	private sender?: { key: string; sender: PushSender };
	private readonly alerted = new Set<string>();
	private badgeTimer?: ReturnType<typeof setTimeout>;
	/** The latest failure, for `/pager status`. Cleared by the next push that gets through. */
	lastError?: string;

	constructor(
		private readonly state: HostState,
		private readonly connect: SenderFactory = credentials => new ApnsClient(credentials),
		private readonly now: () => number = Date.now,
	) {}

	/** A request opened or changed. `isNew` when the hub had not seen it open before. */
	opened(request: PendingRequest, openCount: number, isNew: boolean): void {
		if (!isNew || this.alerted.has(request.requestId)) return;
		// A leader that just took over hears every open request again; those were paged already.
		if (this.now() - Date.parse(request.createdAt) > FRESH_MS) return;
		this.alerted.add(request.requestId);
		if (this.alerted.size > ALERTED_MAX) this.alerted.delete(this.alerted.values().next().value!);
		clearTimeout(this.badgeTimer);
		void this.deliver(questionMessage(request, openCount, this.state.config.pushPreview));
	}

	/** An open request closed: settle the badge once a burst of closes is over. */
	closed(openCount: number): void {
		clearTimeout(this.badgeTimer);
		this.badgeTimer = setTimeout(() => void this.deliver(badgeMessage(openCount)), BADGE_DEBOUNCE_MS);
		this.badgeTimer.unref?.();
	}

	/** Page every registered device with a test banner. */
	test(openCount: number): Promise<DeliveryReport[]> {
		return this.deliver(testMessage(this.state.config.hostName, openCount));
	}

	stop(): void {
		clearTimeout(this.badgeTimer);
		this.sender?.sender.close();
		this.sender = undefined;
	}

	private currentSender(): PushSender | undefined {
		const credentials = this.state.apns();
		if (!credentials) return undefined;
		const key = `${credentials.teamId}:${credentials.keyId}:${credentials.privateKey}`;
		if (this.sender?.key !== key) {
			this.sender?.sender.close();
			this.sender = { key, sender: this.connect(credentials) };
		}
		return this.sender.sender;
	}

	private async deliver(message: ApnsMessage): Promise<DeliveryReport[]> {
		const devices = this.state.devices().filter(device => device.push);
		const sender = devices.length > 0 ? this.currentSender() : undefined;
		if (!sender) return [];
		return Promise.all(
			devices.map(async device => {
				const push = device.push!;
				const result = await sender.send(push, message);
				if (result.ok) this.lastError = undefined;
				else {
					this.lastError = describeFailure(result);
					if (isDeadToken(result)) this.state.setPush(device.deviceId, undefined, push.token);
				}
				return { device: device.name, result };
			}),
		);
	}
}
