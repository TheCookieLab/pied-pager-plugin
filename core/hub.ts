/**
 * One computer, one address for devices. Every agent process on the computer (each Oh My Pi or Pi
 * window) runs a {@link Bridge};
 * the first to bind the loopback agent port becomes the leader and serves devices, the others connect
 * to it and publish their requests there. When the leader exits, the others elect a new one and
 * publish again, so a device sees every open request of every session on the computer.
 *
 * The leader only relays: answers go back to the process that owns the request, whose
 * {@link RequestBook} decides them.
 */
import * as os from "node:os";
import { MissingDependencyError } from "./deps";
import { agentProof, hostCertificate, keyFingerprint, normalizeCode, randomToken, sameSecret, sha256Hex, Signer, verify } from "./crypto";
import {
	type AnswerSubmission,
	type HostEvent,
	type HostInfo,
	type PairingOffer,
	type PairRequest,
	type PendingRequest,
	PROTOCOL_VERSION,
	type PushTokenRequest,
	type PushTokenResponse,
	pairSigningString,
	type Receipt,
	requestSigningString,
	responseSigningString,
} from "./protocol";
import { type DeliveryReport, PushNotifier, RELAY_CREDENTIAL, type SenderFactory } from "./push";
import type { RequestBook } from "./requests";
import { type AgentPeer, type Served, serveAgent, serveHttp } from "./serve";
import type { HostConfig, HostState, PairedDevice } from "./state";
import { DEFAULT_TIMING, type Timing, timing } from "./timing";

/** Requests signed further than this from the host's clock are refused. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
const PING_MS = 15_000;
const RELAY_TIMEOUT_MS = 10_000;
const MAX_BODY = 256 * 1024;

// ---------------------------------------------------------------------------------------------
// Where devices can reach this computer

/** Tailscale hands out addresses in 100.64.0.0/10. */
export function isTailscaleAddress(address: string): boolean {
	const parts = address.split(".").map(Number);
	return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

function ipv4Addresses(): string[] {
	return Object.values(os.networkInterfaces())
		.flat()
		.filter(entry => entry && entry.family === "IPv4" && !entry.internal)
		.map(entry => entry!.address);
}

export interface ListenPlan {
	/** Addresses the device server binds. Empty when it cannot listen as configured. */
	hosts: string[];
	/** Base URLs a device can use, best first. */
	urls: string[];
	/** Why devices on other machines cannot reach this computer, when they cannot. */
	note?: string;
}

/** Why the device server couldn't open its port, and what to do about it. */
function listenFailure(hostname: string, port: number, error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	const detail = error instanceof Error ? error.message : String(error);
	if (code === "EADDRINUSE" || /in use/i.test(detail)) {
		return `Port ${port} on ${hostname} is already taken by another program. Close it, or pick another "port" in Pied Pager's config.json and restart your agent windows.`;
	}
	if (code === "EADDRNOTAVAIL") {
		return `This computer has no address ${hostname} right now. Check "listen" in Pied Pager's config.json, or set it back to "auto".`;
	}
	return `Couldn't listen on ${hostname}:${port}: ${detail}`;
}

export function listenPlan(config: Pick<HostConfig, "listen" | "port">, addresses = ipv4Addresses()): ListenPlan {
	const url = (host: string) => `https://${host}:${config.port}`;
	const tailscale = addresses.filter(isTailscaleAddress);
	switch (config.listen) {
		case "auto":
			if (tailscale.length > 0) return { hosts: [tailscale[0]!], urls: [url(tailscale[0]!)] };
			return {
				hosts: ["127.0.0.1"],
				urls: [url("127.0.0.1")],
				note: "Tailscale isn't running, so only this computer can connect. Start Tailscale to reach your phone from anywhere, or set \"listen\": \"lan\" in Pied Pager's config.json to use your home network. Then restart your agent windows.",
			};
		case "tailscale":
			if (tailscale.length > 0) return { hosts: [tailscale[0]!], urls: [url(tailscale[0]!)] };
			return { hosts: [], urls: [], note: "Tailscale isn't running, so devices can't connect. Start Tailscale, then restart your agent windows." };
		case "lan": {
			const ordered = [...tailscale, ...addresses.filter(address => !isTailscaleAddress(address))];
			return { hosts: ["0.0.0.0"], urls: ordered.map(url) };
		}
		case "loopback":
			return { hosts: ["127.0.0.1"], urls: [url("127.0.0.1")] };
		default:
			return { hosts: [config.listen], urls: [url(config.listen)] };
	}
}

// ---------------------------------------------------------------------------------------------
// Leader: serves devices and relays to owners

/** Something that owns requests and decides answers to them: a local book or a follower process. */
interface Owner {
	submit(submission: AnswerSubmission, device: PairedDevice): Promise<Receipt>;
}

interface StreamClient {
	deviceId: string;
	requestTime: number;
	send(chunk: string): void;
	close(): void;
}

/**
 * The loopback agent channel. Both sides prove they hold the computer's agent token without sending it:
 * the follower says hello with a nonce, the leader answers with its own nonce and a proof over both, and
 * the follower answers that only once the leader's proof checks out. So a program squatting on the port
 * learns neither the token nor any question, and a follower can't join without the token.
 */
type AgentMessage =
	/** `token` is what followers before the challenge sent; leaders still accept it so old windows keep working. */
	| { type: "hello"; nonce?: string; token?: string }
	| { type: "challenge"; nonce: string; proof: string }
	| { type: "auth"; proof: string }
	/** The leader's answer to a good hello: where devices reach it. Leaders before HTTPS never send it. */
	| { type: "welcome"; urls: string[] }
	| { type: "update"; request: PendingRequest }
	| { type: "route"; requestId: string }
	| { type: "receipt"; id: number; receipt: Receipt }
	| { type: "submit"; id: number; submission: AnswerSubmission; device: PairedDevice };

interface AgentSocketData {
	authed: boolean;
	owner?: RemoteOwner;
	/** The follower's hello nonce and this leader's challenge nonce, between hello and auth. */
	challenge?: { follower: string; leader: string };
}

const NONCE = /^[A-Za-z0-9_-]{16,128}$/;

class RemoteOwner implements Owner {
	private nextId = 1;
	private readonly pending = new Map<number, (receipt: Receipt) => void>();
	constructor(private readonly socket: AgentPeer<AgentSocketData>) {}

	submit(submission: AnswerSubmission, device: PairedDevice): Promise<Receipt> {
		const id = this.nextId++;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve({ status: "rejected", requestId: submission.requestId, reason: "session_ended" });
			}, RELAY_TIMEOUT_MS);
			this.pending.set(id, receipt => {
				clearTimeout(timer);
				resolve(receipt);
			});
			this.socket.send(JSON.stringify({ type: "submit", id, submission, device } satisfies AgentMessage));
		});
	}

	settle(id: number, receipt: Receipt): void {
		this.pending.get(id)?.(receipt);
		this.pending.delete(id);
	}

	dropAll(): void {
		for (const [id, resolve] of this.pending) {
			resolve({ status: "rejected", requestId: "", reason: "session_ended" });
			this.pending.delete(id);
		}
	}
}

/** Matches the request book's receipt lifetime: retries of an accepted answer stay idempotent for a day. */
const CLOSED_ROUTE_TTL_MS = 24 * 60 * 60 * 1000;
const CLOSED_ROUTES_MAX = 1024;

export class Hub {
	private readonly mirror = new Map<string, { request: PendingRequest; owner: Owner }>();
	/** Who owned recently closed requests, so a device retrying a lost answer reaches the owner's stored receipt. */
	private readonly closedOwners = new Map<string, { owner: Owner; at: number }>();
	private readonly clients = new Set<StreamClient>();
	private agentServer?: Served;
	private deviceServers: Served[] = [];
	private pinger?: ReturnType<typeof setInterval>;
	readonly plan: ListenPlan;
	readonly push: PushNotifier;
	deviceError?: string;

	private constructor(
		private readonly state: HostState,
		private readonly signer: Signer,
		pushSender: SenderFactory | undefined,
		timing: Timing,
	) {
		this.plan = listenPlan(state.config);
		this.push = new PushNotifier(state, pushSender, Date.now, timing.badgeDebounceMs);
	}

	/** Become the leader, or undefined when another process already is. */
	static async tryLead(state: HostState, signer: Signer, pushSender: SenderFactory | undefined, timing: Timing): Promise<Hub | undefined> {
		const hub = new Hub(state, signer, pushSender, timing);
		try {
			hub.agentServer = await serveAgent<AgentSocketData>({
				hostname: "127.0.0.1",
				port: state.config.port + 1,
				data: () => ({ authed: false }),
				message: (socket, raw) => hub.onAgentMessage(socket, raw),
				close: socket => hub.onAgentClose(socket),
			});
		} catch (error) {
			// A missing install isn't another process leading; say so rather than follow nobody.
			if (error instanceof MissingDependencyError) throw error;
			return undefined;
		}
		const tls = hub.plan.hosts.length > 0 ? hostCertificate(state.hostKey) : undefined;
		for (const hostname of hub.plan.hosts) {
			try {
				hub.deviceServers.push(
					await serveHttp({
						hostname,
						port: state.config.port,
						tls,
						idleTimeoutSeconds: 30,
						maxBodyBytes: MAX_BODY,
						fetch: (req, keepOpen) => hub.handle(req, keepOpen),
					}),
				);
			} catch (error) {
				hub.deviceError = listenFailure(hostname, state.config.port, error);
			}
		}
		if (hub.plan.hosts.length > 0 && hub.deviceServers.length === 0 && !hub.deviceError) hub.deviceError = "Devices can't connect: Pied Pager isn't listening for them. Restart this window to try again.";
		hub.pinger = setInterval(() => hub.ping(), PING_MS);
		hub.pinger.unref?.();
		return hub;
	}

	/** Base URLs devices can use right now. */
	get urls(): string[] {
		return this.deviceServers.length > 0 ? this.plan.urls : [];
	}

	stop(): void {
		clearInterval(this.pinger);
		this.push.stop();
		for (const client of this.clients) client.close();
		this.clients.clear();
		for (const server of this.deviceServers) server.stop();
		this.agentServer?.stop();
		this.deviceServers = [];
		this.agentServer = undefined;
	}

	/** Record a request's latest state from its owner and tell connected devices. */
	update(request: PendingRequest, owner: Owner): void {
		const wasOpen = this.mirror.has(request.requestId);
		if (request.state === "open") {
			this.mirror.set(request.requestId, { request, owner });
			this.broadcast({ type: "request", request });
			this.push.opened(request, this.mirror.size, !wasOpen);
		} else {
			this.mirror.delete(request.requestId);
			this.rememberClosed(request.requestId, owner);
			this.broadcast({ type: "closed", request });
			if (wasOpen) this.push.closed(this.mirror.size);
		}
	}

	/** Route retries for an already closed request to its owner, without telling devices anything. */
	route(requestId: string, owner: Owner): void {
		if (!this.mirror.has(requestId)) this.rememberClosed(requestId, owner);
	}

	private rememberClosed(requestId: string, owner: Owner): void {
		const now = Date.now();
		this.closedOwners.delete(requestId);
		this.closedOwners.set(requestId, { owner, at: now });
		for (const [id, entry] of this.closedOwners) {
			if (this.closedOwners.size <= CLOSED_ROUTES_MAX && now - entry.at <= CLOSED_ROUTE_TTL_MS) break;
			this.closedOwners.delete(id);
		}
	}

	/** An owner went away: its open requests can no longer be answered, and its receipts are gone with it. */
	private dropOwner(owner: Owner): void {
		for (const { request, owner: entryOwner } of [...this.mirror.values()]) {
			if (entryOwner !== owner) continue;
			this.update({ ...request, state: "session_ended", closedAt: new Date().toISOString() }, owner);
		}
		for (const [id, entry] of [...this.closedOwners]) if (entry.owner === owner) this.closedOwners.delete(id);
	}

	openRequests(): PendingRequest[] {
		return [...this.mirror.values()].map(entry => entry.request);
	}

	hostInfo(): HostInfo {
		return {
			protocol: PROTOCOL_VERSION,
			hostId: this.state.config.hostId,
			hostName: this.state.config.hostName,
			hostPublicKey: this.signer.publicKey,
			remoteApprovals: false,
		};
	}

	// --- Agent channel (followers) ---

	private onAgentMessage(socket: AgentPeer<AgentSocketData>, raw: string): void {
		let message: AgentMessage;
		try {
			message = JSON.parse(raw);
		} catch {
			socket.close(1003, "Bad message");
			return;
		}
		if (!socket.data.authed) {
			const token = this.state.agentToken;
			const challenge = socket.data.challenge;
			let authed = false;
			if (message?.type === "hello" && !challenge && typeof message.nonce === "string" && NONCE.test(message.nonce)) {
				const leader = randomToken();
				socket.data.challenge = { follower: message.nonce, leader };
				socket.send(JSON.stringify({ type: "challenge", nonce: leader, proof: agentProof(token, "leader", leader, message.nonce) } satisfies AgentMessage));
				return;
			}
			if (message?.type === "auth" && challenge) authed = sameSecret(message.proof, agentProof(token, "follower", challenge.follower, challenge.leader));
			else if (message?.type === "hello" && !challenge) authed = sameSecret(message.token, token);
			if (!authed) {
				socket.close(1008, "Bad token");
				return;
			}
			socket.data.authed = true;
			socket.data.challenge = undefined;
			socket.data.owner = new RemoteOwner(socket);
			socket.send(JSON.stringify({ type: "welcome", urls: this.urls } satisfies AgentMessage));
			return;
		}
		const owner = socket.data.owner!;
		if (message.type === "update") this.update(message.request, owner);
		else if (message.type === "route" && typeof message.requestId === "string") this.route(message.requestId, owner);
		else if (message.type === "receipt") owner.settle(message.id, message.receipt);
	}

	private onAgentClose(socket: AgentPeer<AgentSocketData>): void {
		const owner = socket.data.owner;
		if (!owner) return;
		owner.dropAll();
		this.dropOwner(owner);
	}

	// --- Device HTTP API ---

	private async respond(body: unknown, requestTime: number, status = 200, headers: Record<string, string> = {}): Promise<Response> {
		const text = JSON.stringify(body);
		const signature = await this.signer.sign(responseSigningString(requestTime, sha256Hex(text)));
		return new Response(text, {
			status,
			headers: { "content-type": "application/json", "x-pp-host-signature": signature, ...headers },
		});
	}

	private async handle(req: Request, keepOpen: () => void): Promise<Response> {
		const url = new URL(req.url);
		const requestTime = Number(req.headers.get("x-pp-time"));
		const time = Number.isFinite(requestTime) ? requestTime : 0;
		const route = `${req.method} ${url.pathname}`;
		const length = Number(req.headers.get("content-length") ?? 0);
		if (length > MAX_BODY) return this.respond({ error: "too_large" }, time, 413);
		const body = req.method === "GET" ? "" : await req.text();
		if (body.length > MAX_BODY) return this.respond({ error: "too_large" }, time, 413);

		if (route === "GET /v1/host") return this.respond(this.hostInfo(), time);
		if (route === "POST /v1/pair") return this.pair(body, time);

		const known = ["GET /v1/requests", "GET /v1/events", "POST /v1/answers", "POST /v1/pairing-codes", "POST /v1/push-token"];
		if (!known.includes(route)) return this.respond({ error: "not_found" }, time, 404);

		const device = this.state.device(req.headers.get("x-pp-device") ?? "");
		if (!device) return this.respond({ error: "unpaired_device" }, time, 401);
		if (!Number.isFinite(requestTime) || Math.abs(Date.now() - requestTime) > CLOCK_SKEW_MS) {
			return this.respond({ error: "clock_skew", hostTime: Date.now() }, time, 401);
		}
		const signed = requestSigningString(req.method, url.pathname + url.search, requestTime, sha256Hex(body));
		if (!(await verify(device.publicKey, signed, req.headers.get("x-pp-signature") ?? ""))) {
			return this.respond({ error: "bad_signature" }, time, 401);
		}

		if (route === "GET /v1/requests") return this.respond({ host: this.hostInfo(), requests: this.openRequests() }, time);
		if (route === "GET /v1/events") {
			keepOpen();
			return this.events(device, requestTime);
		}
		if (route === "POST /v1/pairing-codes") return this.respond(this.pairingOffer(), time);
		if (route === "POST /v1/push-token") return this.pushToken(body, device, time);
		return this.answer(body, device, time);
	}

	/** The device tells this computer where APNs reaches it, or ("" token) that it wants no pushes. */
	private pushToken(body: string, device: PairedDevice, time: number): Promise<Response> {
		let registration: Partial<PushTokenRequest>;
		try {
			registration = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const { token, environment, topic, relay } = registration;
		if (
			(relay !== undefined && (typeof relay !== "string" || !RELAY_CREDENTIAL.test(relay))) ||
			typeof token !== "string" ||
			!/^([0-9A-Fa-f]{64,200})?$/.test(token) ||
			(environment !== "development" && environment !== "production") ||
			typeof topic !== "string" ||
			!/^[A-Za-z0-9.-]{1,155}$/.test(topic)
		) {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const push = token
			? { token: token.toLowerCase(), environment, topic, ...(relay ? { relay } : {}), updatedAt: new Date().toISOString() }
			: undefined;
		const registered = this.state.setPush(device.deviceId, push) && push !== undefined;
		const via = this.state.apns() ? "key" : push?.relay ? "relay" : null;
		return this.respond({ registered, hostReady: via !== null, via } satisfies PushTokenResponse, time);
	}

	/** A paired device asks for a fresh one-time code, so it can hand pairing to a companion (its watch). */
	private pairingOffer(): PairingOffer {
		const { code, expiresAt } = this.state.createPairingCode();
		return {
			hostId: this.state.config.hostId,
			hostName: this.state.config.hostName,
			urls: this.urls,
			code,
			keyFingerprint: keyFingerprint(this.signer.publicKey),
			expiresAt,
		};
	}

	private async pair(body: string, time: number): Promise<Response> {
		let pair: Partial<PairRequest>;
		try {
			pair = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const { code, deviceId, deviceName, publicKey, proof } = pair;
		if (
			typeof code !== "string" ||
			typeof deviceId !== "string" ||
			!/^[A-Za-z0-9-]{8,64}$/.test(deviceId) ||
			typeof deviceName !== "string" ||
			typeof publicKey !== "string" ||
			typeof proof !== "string"
		) {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const normalized = normalizeCode(code);
		// The code is spent first, so a bad proof still costs an attempt.
		if (!this.state.consumePairingCode(normalized)) return this.respond({ error: "bad_code" }, time, 403);
		if (!(await verify(publicKey, pairSigningString(this.state.config.hostId, normalized, deviceId), proof))) {
			return this.respond({ error: "bad_proof" }, time, 403);
		}
		const device: PairedDevice = {
			deviceId,
			name: deviceName.trim().slice(0, 64) || "Device",
			publicKey,
			pairedAt: new Date().toISOString(),
		};
		this.state.addDevice(device);
		return this.respond({ host: this.hostInfo(), deviceId }, time);
	}

	private async answer(body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: AnswerSubmission;
		try {
			submission = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const entry = this.mirror.get(submission?.requestId) ?? this.closedOwners.get(submission?.requestId);
		const receipt: Receipt = entry
			? await entry.owner.submit(submission, device)
			: { status: "rejected", requestId: String(submission?.requestId ?? ""), reason: "unknown_request" };
		return this.respond(receipt, time);
	}

	private events(device: PairedDevice, requestTime: number): Response {
		let client: StreamClient | undefined;
		const stream = new ReadableStream<Uint8Array>({
			start: controller => {
				const encoder = new TextEncoder();
				let open = true;
				client = {
					deviceId: device.deviceId,
					requestTime,
					send: chunk => {
						if (!open) return;
						try {
							controller.enqueue(encoder.encode(chunk));
						} catch {
							client?.close();
						}
					},
					close: () => {
						if (!open) return;
						open = false;
						this.clients.delete(client!);
						try {
							controller.close();
						} catch {}
					},
				};
				this.clients.add(client);
				void this.sendEvent(client, { type: "snapshot", host: this.hostInfo(), requests: this.openRequests() });
			},
			cancel: () => client?.close(),
		});
		return new Response(stream, {
			headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" },
		});
	}

	/**
	 * One SSE message per event. Its data is `{"payload": <event JSON text>, "signature": …}`, the
	 * signature over the payload bound to the time the stream was opened, so a device checks each event.
	 */
	private async sendEvent(client: StreamClient, event: HostEvent): Promise<void> {
		const payload = JSON.stringify(event);
		const signature = await this.signer.sign(responseSigningString(client.requestTime, sha256Hex(payload)));
		client.send(`event: ${event.type}\ndata: ${JSON.stringify({ payload, signature })}\n\n`);
	}

	private broadcast(event: HostEvent): void {
		for (const client of [...this.clients]) {
			if (this.revokeIfUnpaired(client)) continue;
			void this.sendEvent(client, event);
		}
	}

	private revokeIfUnpaired(client: StreamClient): boolean {
		if (this.state.device(client.deviceId)) return false;
		void this.sendEvent(client, { type: "revoked" }).finally(() => client.close());
		return true;
	}

	private ping(): void {
		for (const client of [...this.clients]) {
			if (!this.revokeIfUnpaired(client)) client.send(": ping\n\n");
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Bridge: what each agent process runs

const OUTDATED_LEADER =
	"Another agent window runs an older Pied Pager, so this window's questions can't reach your devices yet. Restart that window and they'll pick up the new one.";

export interface BridgeOptions {
	pushSender?: SenderFactory;
	timing?: Partial<Timing>;
}

export type BridgeStatus =
	| { role: "leader"; urls: string[]; note?: string; error?: string }
	| { role: "follower"; urls: string[]; note?: string }
	| { role: "offline"; error?: string };

/**
 * Connects this process's {@link RequestBook} to the computer's hub, leading it when no other process
 * does, and keeps that connection through leader changes.
 */
export class Bridge {
	private hub?: Hub;
	private socket?: WebSocket;
	/**
	 * What the leader said in its welcome, set only once it proved it holds the agent token. Undefined while
	 * following one too old to prove it: that one gets no questions.
	 */
	private leaderUrls?: string[];
	/** Follows that ended without a welcome in a row, for backing off from a leader that won't let this process in. */
	private failedFollows = 0;
	private stopped = false;
	private retry?: ReturnType<typeof setTimeout>;
	private readonly localOwner: Owner;
	private unsubscribe?: () => void;
	private connecting?: Promise<void>;
	/** Why this process can neither lead nor follow until the user fixes something (a missing install). */
	private startError?: string;

	constructor(
		private readonly state: HostState,
		private readonly book: RequestBook,
		private readonly signer: Signer,
		private readonly pushSender?: SenderFactory,
		private readonly timing: Timing = DEFAULT_TIMING,
	) {
		this.localOwner = { submit: (submission, device) => this.book.submit(submission, device) };
	}

	/** Tests pass a `pushSender` that stands in for APNs, and shorter waits. */
	static async create(state: HostState, book: RequestBook, options: BridgeOptions = {}): Promise<Bridge> {
		return new Bridge(state, book, await Signer.from(state.hostKey), options.pushSender, timing(options.timing));
	}

	/** The latest push failure, when this process leads (only the leader pages devices). */
	get pushError(): string | undefined {
		return this.hub?.push.lastError;
	}

	/** Page every registered device with a test banner, from this process whether it leads or not. */
	async testPush(): Promise<DeliveryReport[]> {
		const notifier = new PushNotifier(this.state, this.pushSender, Date.now, this.timing.badgeDebounceMs);
		try {
			return await notifier.test(this.hub?.openRequests().length ?? this.book.open().length);
		} finally {
			notifier.stop();
		}
	}

	/** Zero this computer's share of the badge on devices it just unpaired. Best effort. */
	async releaseBadges(devices: PairedDevice[]): Promise<void> {
		const notifier = new PushNotifier(this.state, this.pushSender, Date.now, this.timing.badgeDebounceMs);
		try {
			await notifier.release(devices);
		} catch {
			// The relay ages the count out after a week anyway.
		} finally {
			notifier.stop();
		}
	}

	get keyFingerprint(): string {
		return keyFingerprint(this.signer.publicKey);
	}

	status(): BridgeStatus {
		if (this.hub) return { role: "leader", urls: this.hub.urls, note: this.hub.plan.note, error: this.hub.deviceError };
		if (this.socket?.readyState === WebSocket.OPEN) {
			return this.leaderUrls
				? { role: "follower", urls: this.leaderUrls }
				: { role: "follower", urls: [], note: OUTDATED_LEADER };
		}
		return { role: "offline", error: this.startError };
	}

	/**
	 * Whether paired devices can reach this computer right now: `unreachable` when nothing serves them
	 * or the listen plan fell back to this computer alone (e.g. `auto` without Tailscale), `unknown`
	 * while starting or between leaders.
	 */
	reach(): "reachable" | "unreachable" | "unknown" {
		const status = this.status();
		if (status.role === "offline") return status.error ? "unreachable" : "unknown";
		if (status.role === "follower" && !this.leaderUrls) return "unknown";
		if (status.urls.length === 0 || (status.role === "leader" && status.note)) return "unreachable";
		return "reachable";
	}

	/** Base URLs a device can use, from whichever process leads. */
	urls(): string[] {
		return this.hub?.urls ?? this.leaderUrls ?? [];
	}

	start(): Promise<void> {
		this.unsubscribe ??= this.book.subscribe(request => this.forward(request));
		// Already leading or following: nothing to do. Elections happen only when neither holds.
		if (this.hub || this.socket?.readyState === WebSocket.OPEN || this.startError) return Promise.resolve();
		this.connecting ??= this.connect().finally(() => (this.connecting = undefined));
		return this.connecting;
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.retry);
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.socket?.close();
		this.socket = undefined;
		this.hub?.stop();
		this.hub = undefined;
	}

	/** The socket to the leader, once the leader proved itself. */
	private get leader(): WebSocket | undefined {
		return this.leaderUrls && this.socket?.readyState === WebSocket.OPEN ? this.socket : undefined;
	}

	private forward(request: PendingRequest): void {
		if (this.hub) this.hub.update(request, this.localOwner);
		else this.leader?.send(JSON.stringify({ type: "update", request } satisfies AgentMessage));
	}

	/** Tell a (new) leader about everything this process owns: open requests, and closed ones retries may still reach. */
	private republish(): void {
		for (const requestId of this.book.closedIds()) {
			if (this.hub) this.hub.route(requestId, this.localOwner);
			else this.leader?.send(JSON.stringify({ type: "route", requestId } satisfies AgentMessage));
		}
		for (const request of this.book.open()) this.forward(request);
	}

	private async connect(): Promise<void> {
		if (this.stopped) return;
		clearTimeout(this.retry);
		let hub: Hub | undefined;
		try {
			hub = await Hub.tryLead(this.state, this.signer, this.pushSender, this.timing);
		} catch (error) {
			if (!(error instanceof MissingDependencyError)) throw error;
			this.startError = error.message;
			return;
		}
		if (this.stopped) {
			hub?.stop();
			return;
		}
		if (hub) {
			this.hub = hub;
			this.republish();
			return;
		}
		await this.follow();
	}

	private follow(): Promise<void> {
		return new Promise(resolve => {
			const socket = new WebSocket(`ws://127.0.0.1:${this.state.config.port + 1}/v1/agent`);
			this.socket = socket;
			const nonce = randomToken();
			let leaderNonce: string | undefined;
			let welcomed = false;
			socket.onopen = () => {
				socket.send(JSON.stringify({ type: "hello", nonce } satisfies AgentMessage));
				// A leader too old to prove itself gets no questions; status() names it.
				setTimeout(resolve, this.timing.welcomeWaitMs).unref?.();
			};
			socket.onmessage = async event => {
				let message: AgentMessage;
				try {
					message = JSON.parse(String(event.data));
				} catch {
					return;
				}
				if (message?.type === "challenge" && leaderNonce === undefined && typeof message.nonce === "string") {
					// Whoever holds the port must prove it knows the token before it hears anything from us.
					if (!sameSecret(message.proof, agentProof(this.state.agentToken, "leader", message.nonce, nonce))) {
						socket.close();
						return;
					}
					leaderNonce = message.nonce;
					socket.send(JSON.stringify({ type: "auth", proof: agentProof(this.state.agentToken, "follower", nonce, leaderNonce) } satisfies AgentMessage));
					return;
				}
				if (leaderNonce === undefined) return;
				if (message?.type === "welcome" && !welcomed && Array.isArray(message.urls)) {
					welcomed = true;
					this.failedFollows = 0;
					this.leaderUrls = message.urls.filter(url => typeof url === "string");
					this.republish();
					resolve();
					return;
				}
				if (!welcomed || message?.type !== "submit") return;
				// Trust only this computer's own pairing records, never a device the socket describes.
				const receipt = await this.book.submit(message.submission, this.state.device(message.device?.deviceId ?? ""));
				if (socket.readyState === WebSocket.OPEN) {
					socket.send(JSON.stringify({ type: "receipt", id: message.id, receipt } satisfies AgentMessage));
				}
			};
			socket.onclose = () => {
				if (this.socket === socket) {
					this.socket = undefined;
					this.leaderUrls = undefined;
				}
				// Settle the pending start even mid-welcome-wait, so the retry below runs a fresh election
				// instead of reusing this attempt's promise.
				resolve();
				if (this.stopped) return;
				// The leader left (or was never ready): elect again after a short random pause, longer each
				// time a leader turns this process away, so a stranger holding the port can't make it spin.
				if (!welcomed) this.failedFollows++;
				const backoff = Math.min(5000, 50 * 2 ** Math.min(this.failedFollows, 7));
				this.retry = setTimeout(() => void this.start(), backoff + Math.random() * 250);
				this.retry.unref?.();
			};
		});
	}
}
