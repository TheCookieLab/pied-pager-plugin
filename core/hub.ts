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
import { agentProof, fromBase64, hostCertificate, keyFingerprint, normalizeCode, randomToken, sameSecret, sha256Hex, Signer, verify } from "./crypto";
import { type LaunchHandoff, Launches, LaunchStore, type TerminalHost, TmuxHost } from "./launch";
import { ProjectStore, wireProject } from "./projects";
import { appendAudit, checkPromptKey, type GateResult, parseCompact, parseEnd, parseLaunch, parseModel, parsePrompt, parseStop, PromptGate, promptingStatus, provenKey } from "./prompts";
import {
	type AnswerSubmission,
	type CompactReceipt,
	type CompactRejectReason,
	type EndReceipt,
	type HostEvent,
	type HostInfo,
	type ModelReceipt,
	type ModelRejectReason,
	type ModelsResponse,
	type PairingOffer,
	type PairRequest,
	type PendingRequest,
	type PlusRequest,
	type PlusResponse,
	type ProjectsResponse,
	PROTOCOL_VERSION,
	type PushTokenRequest,
	type PushTokenResponse,
	pairSigningString,
	type PromptingStatus,
	type PromptReceipt,
	type PromptRejectReason,
	type PromptSubmission,
	type Receipt,
	requestSigningString,
	responseSigningString,
	type SessionsResponse,
	type StopReceipt,
	type StopSubmission,
	type SudoStatus,
	sudoKeySigningString,
	type TurnResponse,
	type TurnsResponse,
	type WireSession,
	type WireTurn,
} from "./protocol";
import { PREVIEW_KEY } from "./preview";
import { type DeliveryReport, type OpenCounts, PushNotifier, RELAY_CREDENTIAL, type SenderFactory } from "./push";
import type { RequestBook } from "./requests";
import { type DeviceModelChange, type DevicePrompt, type SessionFinish, SessionStore, type SessionTracker } from "./sessions";
import { PairingThrottle } from "./pairing";
import { type AgentPeer, type Served, serveAgent, serveHttp } from "./serve";
import type { HostConfig, HostState, PairedDevice } from "./state";
import {
	type InstalledSudo,
	installedSudo,
	keyHex,
	type SudoAsk,
	SudoDesk,
	sudoKeyId,
	SudoListener,
	type SudoReply,
	type SudoResult,
	type SudoSystem,
	sudoSocketPath,
	sudoSystem,
	type SudoWindow,
} from "./sudo";
import { DEFAULT_TIMING, type Timing, timing } from "./timing";

/** Requests signed further than this from the host's clock are refused. */
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
const PING_MS = 15_000;
const RELAY_TIMEOUT_MS = 10_000;
const MAX_BODY = 256 * 1024;
/** How often the leader drops ended sessions whose 30 days are up. */
const PRUNE_MS = 60 * 60 * 1000;
/** How long a new leader waits for running processes to claim their saved sessions before calling the rest ended. */
export const ORPHAN_GRACE_MS = 20_000;
const TURNS_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/turns$/;
const TURN_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/turns\/([^/]{1,200})$/;
const STOP_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/stop$/;
const END_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/end$/;
const MODELS_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/models$/;
const MODEL_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/model$/;
const COMPACT_ROUTE = /^\/v1\/sessions\/([^/]{1,200})\/compact$/;
/** How long a window a device started waits for the leader to hand over its prompt. */
const COLLECT_TIMEOUT_MS = 5000;
/** A stop's answer is kept past the 5 minutes its signature stays fresh, so any retry finds it. */
const STOP_KEPT_MS = 10 * 60 * 1000;
/** How often the leader checks whether a connected device's grant to prompt changed (`/pager allow` in any window). */
const GRANT_CHECK_MS = 2000;
/** Binding a port another server here just let go of can take a moment: tries this many times, this far apart. */
const REBIND_TRIES = 10;
const REBIND_GAP_MS = 100;

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** What this version of the host can do beyond questions (see {@link HostInfo.capabilities}). */
export const CAPABILITIES = ["sessions", "prompts", "follow", "previews", "fullTurns", "practice", "launch", "models", "compact"];
/** Added to {@link CAPABILITIES} while an agent here passes its own approval prompts through. */
export const APPROVALS_CAPABILITY = "approvals";
/** A device that shows approval prompts says so with this query on `GET /v1/events` and `GET /v1/requests`. */
export const APPROVALS_QUERY = "approvals";

/** On a Mac that can be set up for Remote Sudo. */
export const SUDO_CAPABILITY = "sudo";
/** A device that approves sudo says so with this query, on the same routes. */
export const SUDO_QUERY = "sudo";

/** Which kinds of request beyond questions an app said it shows. */
interface Shown {
	approvals: boolean;
	sudo: boolean;
}
const EVERYTHING: Shown = { approvals: true, sudo: true };

/** Whether an app may hear about `request`: anything but a question goes only to apps that said they show it. */
function shows(request: PendingRequest, app: Shown): boolean {
	if (request.kind === undefined) return true;
	return request.kind === "permission" ? app.approvals : app.sudo;
}

function openCounts(requests: readonly PendingRequest[]): OpenCounts {
	const count = (kind: PendingRequest["kind"]) => requests.filter(request => request.kind === kind).length;
	return { questions: count(undefined), approvals: count("permission"), sudo: count("sudo") };
}

// ---------------------------------------------------------------------------------------------
// Where devices can reach this computer

/** Tailscale hands out addresses in 100.64.0.0/10. */
export function isTailscaleAddress(address: string): boolean {
	const parts = address.split(".").map(Number);
	return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

/**
 * Bridges that containers and virtual machines put on this computer (Docker, Podman, libvirt, LXD,
 * Kubernetes, VirtualBox, VMware). Their addresses only lead into those, never to a phone, and a pairing
 * code offering them sends the phone knocking on doors that can't open.
 */
const VIRTUAL_INTERFACE = /^(docker\d|br-|veth|virbr|vnet|podman|cni|flannel|cali|kube|lxcbr|lxdbr|vboxnet|vmnet|bridge1\d\d$)/;

/** Whether `name` is a container or virtual machine bridge rather than a real network. */
export function isVirtualInterface(name: string): boolean {
	return VIRTUAL_INTERFACE.test(name);
}

/** This computer's own IPv4 addresses a device could reach: loopback and container bridges left out. */
export function ipv4Addresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
	return Object.entries(interfaces)
		.filter(([name]) => !isVirtualInterface(name))
		.flatMap(([, entries]) => entries ?? [])
		.filter(entry => entry.family === "IPv4" && !entry.internal)
		.map(entry => entry.address);
}

export interface ListenPlan {
	/** Addresses the device server binds. Empty when it cannot listen as configured. */
	hosts: string[];
	/** Base URLs a device can use, best first. */
	urls: string[];
	/** Why devices on other machines cannot reach this computer, when they cannot. */
	note?: string;
}

/** Whether this computer can listen on `hostname`. Bun reports a missing address as a port in use, so ask the interfaces. */
function hasAddress(hostname: string): boolean {
	if (hostname === "0.0.0.0" || hostname === "::" || hostname === "localhost") return true;
	return Object.values(os.networkInterfaces()).some(entries => entries?.some(entry => entry.address === hostname));
}

/** Why the device server couldn't open its port, and what to do about it. */
function listenFailure(hostname: string, port: number, error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	const detail = error instanceof Error ? error.message : String(error);
	if (code === "EADDRNOTAVAIL" || !hasAddress(hostname)) {
		return `This computer has no address ${hostname} right now. Pick another with /pager listen, or go back to the default with /pager listen auto.`;
	}
	if (code === "EADDRINUSE" || /in use/i.test(detail)) {
		return `Port ${port} on ${hostname} is already taken by another program. Close it, or pick another "port" in Pied Pager's config.json and restart your agent windows.`;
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
				note: "Tailscale isn't running, so only this computer can connect. Start Tailscale to reach your phone from anywhere (Pied Pager notices within seconds), or run /pager listen lan to use your home network.",
			};
		case "tailscale":
			if (tailscale.length > 0) return { hosts: [tailscale[0]!], urls: [url(tailscale[0]!)] };
			return { hosts: [], urls: [], note: "Tailscale isn't running, so devices can't connect. Start Tailscale (Pied Pager notices within seconds), or run /pager listen lan to use your home network." };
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

/** Something that owns requests and sessions: this process, or a follower process. */
interface Owner {
	submit(submission: AnswerSubmission, device: PairedDevice): Promise<Receipt>;
	/** A page of one of its sessions' turns; undefined when it can't say (an older follower, or gone). */
	turns(sessionId: string, before?: string): Promise<TurnsResponse | undefined>;
	/** One of its sessions' turns, whole; undefined when it has no such turn or can't say (an older follower, or gone). */
	turn(sessionId: string, turnId: string): Promise<WireTurn | undefined>;
	/** Hand a checked prompt to one of its sessions; undefined when it didn't answer in time. */
	prompt(sessionId: string, prompt: DevicePrompt): Promise<PromptReceipt | undefined>;
	stop(sessionId: string, device: { deviceId: string; deviceName: string }): Promise<StopReceipt | undefined>;
	/** The process it runs as; unknown for a follower too old to say, whose sudos are then nobody's. */
	pid?: number;
	/** Ask for a sudo that one of its commands started. */
	sudo: SudoWindow;
	/** What one of its sessions runs on and could; undefined when it can't say (gone, or it didn't answer in time). */
	models(sessionId: string): Promise<ModelsResponse | undefined>;
	/** Hand a checked change of model to one of its sessions; undefined when it didn't answer in time. */
	model(sessionId: string, change: DeviceModelChange): Promise<ModelReceipt | undefined>;
	/** Have one of its sessions compact for a device that was checked; undefined when it didn't answer in time. */
	compact(sessionId: string, device: { deviceId: string; deviceName: string }): Promise<CompactReceipt | undefined>;
}

interface StreamClient extends Shown {
	deviceId: string;
	requestTime: number;
	/** The grant this device last heard about, as JSON. */
	prompting?: string;
	/** Where Remote Sudo stood when this device last heard, as JSON. */
	sudoStatus?: string;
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
	/**
	 * The leader's answer to a good hello: where devices reach it. Leaders before HTTPS never send it.
	 * `approvals` is set by leaders that relay approval prompts; a follower keeps its own from older ones.
	 */
	| { type: "welcome"; urls: string[]; approvals?: boolean }
	/** What a follower's agent can do beyond questions: pass its approval prompts through. Older leaders ignore it. */
	| { type: "abilities"; approvals: boolean }
	/** Where devices reach the leader changed (`/pager listen`, or the network). Followers before it ignore it. */
	| { type: "urls"; urls: string[] }
	| { type: "update"; request: PendingRequest }
	| { type: "route"; requestId: string }
	| { type: "receipt"; id: number; receipt: Receipt }
	| { type: "submit"; id: number; submission: AnswerSubmission; device: PairedDevice }
	/** A follower's session was listed or changed. Leaders before sessions ignore it. */
	| { type: "session"; session: WireSession }
	/** A follower's session finished a run worth a banner. Leaders before finish banners ignore it. */
	| { type: "finished"; finish: SessionFinish }
	/** The leader asks a follower for a page of turns; followers before sessions never answer, so it times out. */
	| { type: "turns"; id: number; sessionId: string; before?: string }
	| { type: "turns_page"; id: number; page: TurnsResponse | null }
	/** The leader asks a follower for one whole turn; followers before whole turns never answer, so it times out. */
	| { type: "turn"; id: number; sessionId: string; turnId: string }
	| { type: "turn_whole"; id: number; turn: WireTurn | null }
	/** The leader hands a checked prompt to the follower that runs the session. Followers before prompts never answer. */
	| { type: "prompt"; id: number; sessionId: string; prompt: DevicePrompt }
	| { type: "prompt_receipt"; id: number; receipt: PromptReceipt }
	| { type: "stop"; id: number; sessionId: string; deviceId: string }
	| { type: "stop_receipt"; id: number; receipt: StopReceipt }
	/** The leader asks a follower what a session runs on and could. Only a follower whose session says its model is asked. */
	| { type: "models"; id: number; sessionId: string }
	| { type: "models_list"; id: number; list: ModelsResponse | null }
	/** The leader hands a checked change of model to the follower that runs the session. */
	| { type: "model"; id: number; sessionId: string; change: DeviceModelChange }
	| { type: "model_receipt"; id: number; receipt: ModelReceipt }
	/** The leader has the follower that runs the session compact it, for a device it checked. */
	| { type: "compact"; id: number; sessionId: string; deviceId: string }
	| { type: "compact_receipt"; id: number; receipt: CompactReceipt }
	/** A window a device started asks for its first prompt, naming the session it runs. Leaders before `launch` never start one. */
	| { type: "launch_collect"; id: number; launchId: string; sessionId: string }
	| { type: "launch_handoff"; id: number; handoff: LaunchHandoff | null }
	/** That window says whether its agent took the prompt. */
	| { type: "launch_settled"; launchId: string; started: boolean }
	/** Which process a follower is, to find the window a sudo came from. Older leaders ignore it. */
	| { type: "window"; pid: number }
	/** The leader hands over a sudo that came from the follower's process, and takes it back when sudo stops waiting. */
	| { type: "sudo"; id: number; ask: SudoAsk }
	| { type: "sudo_end"; id: number }
	| { type: "sudo_reply"; id: number; reply: SudoReply };

interface AgentSocketData {
	authed: boolean;
	owner?: RemoteOwner;
	/** The follower's hello nonce and this leader's challenge nonce, between hello and auth. */
	challenge?: { follower: string; leader: string };
}

const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
/** An agent may refresh a sign-in before it switches, so a change of model gets longer than a prompt. */
const MODEL_SWITCH_TIMEOUT_MS = 8000;

class RemoteOwner implements Owner {
	pid?: number;
	private nextId = 1;
	/** Sudos the follower is asking about. */
	private readonly sudos = new Map<number, (reply: SudoReply) => void>();
	/** Calls waiting for the follower's reply; each settles with undefined when the follower goes. */
	private readonly pending = new Map<number, (reply: unknown) => void>();
	constructor(private readonly socket: AgentPeer<AgentSocketData>) {}

	private ask<T>(message: (id: number) => AgentMessage, timeoutMs = RELAY_TIMEOUT_MS): Promise<T | undefined> {
		const id = this.nextId++;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				resolve(undefined);
			}, timeoutMs);
			this.pending.set(id, reply => {
				clearTimeout(timer);
				resolve(reply as T | undefined);
			});
			this.socket.send(JSON.stringify(message(id)));
		});
	}

	async submit(submission: AnswerSubmission, device: PairedDevice): Promise<Receipt> {
		const receipt = await this.ask<Receipt>(id => ({ type: "submit", id, submission, device }));
		return receipt ?? { status: "rejected", requestId: submission.requestId, reason: "session_ended" };
	}

	turns(sessionId: string, before?: string): Promise<TurnsResponse | undefined> {
		return this.ask<TurnsResponse>(id => ({ type: "turns", id, sessionId, ...(before ? { before } : {}) }), 4000);
	}

	turn(sessionId: string, turnId: string): Promise<WireTurn | undefined> {
		return this.ask<WireTurn>(id => ({ type: "turn", id, sessionId, turnId }), 4000);
	}

	prompt(sessionId: string, prompt: DevicePrompt): Promise<PromptReceipt | undefined> {
		return this.ask<PromptReceipt>(id => ({ type: "prompt", id, sessionId, prompt }), 5000);
	}

	stop(sessionId: string, device: { deviceId: string }): Promise<StopReceipt | undefined> {
		return this.ask<StopReceipt>(id => ({ type: "stop", id, sessionId, deviceId: device.deviceId }), 5000);
	}

	readonly sudo: SudoWindow = (ask, reply) => {
		const id = this.nextId++;
		this.sudos.set(id, reply);
		this.socket.send(JSON.stringify({ type: "sudo", id, ask } satisfies AgentMessage));
		return () => {
			if (this.sudos.delete(id)) this.socket.send(JSON.stringify({ type: "sudo_end", id } satisfies AgentMessage));
		};
	};

	sudoReply(id: number, reply: SudoReply): void {
		const waiting = this.sudos.get(id);
		if (reply.state !== "asking") this.sudos.delete(id);
		waiting?.(reply);
	}

	models(sessionId: string): Promise<ModelsResponse | undefined> {
		return this.ask<ModelsResponse>(id => ({ type: "models", id, sessionId }), 4000);
	}

	model(sessionId: string, change: DeviceModelChange): Promise<ModelReceipt | undefined> {
		return this.ask<ModelReceipt>(id => ({ type: "model", id, sessionId, change }), MODEL_SWITCH_TIMEOUT_MS);
	}

	compact(sessionId: string, device: { deviceId: string }): Promise<CompactReceipt | undefined> {
		return this.ask<CompactReceipt>(id => ({ type: "compact", id, sessionId, deviceId: device.deviceId }), 5000);
	}

	settle(id: number, reply: unknown): void {
		this.pending.get(id)?.(reply);
		this.pending.delete(id);
	}

	dropAll(): void {
		for (const [id, resolve] of this.pending) {
			resolve(undefined);
			this.pending.delete(id);
		}
		for (const id of [...this.sudos.keys()]) this.sudoReply(id, { state: "no" });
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
	private readonly pairingThrottle = new PairingThrottle();
	/** Every listed session: live ones with the process that owns them, ended ones from disk without. */
	private readonly sessions = new Map<string, { session: WireSession; owner?: Owner }>();
	readonly sessionStore: SessionStore;
	private agentServer?: Served;
	private deviceServers: Served[] = [];
	private pinger?: ReturnType<typeof setInterval>;
	private pruner?: ReturnType<typeof setInterval>;
	private orphanTimer?: ReturnType<typeof setTimeout>;
	private grantChecker?: ReturnType<typeof setInterval>;
	private readonly gate: PromptGate;
	/** Sessions devices start and end here. */
	readonly launches: Launches;
	private readonly projects: ProjectStore;
	/** Stops by device and idempotency key, with the answer each got. */
	private readonly stops = new Map<string, { at: number; receipt: Promise<StopReceipt | undefined> }>();
	private currentPlan: ListenPlan;
	/** The `listen` setting {@link currentPlan} follows. */
	private listenSetting: string;
	/** Rebinds run one at a time, in order. */
	private relistening: Promise<void> = Promise.resolve();
	private listenChecker?: ReturnType<typeof setInterval>;
	private tls?: { cert: string; key: string };
	/** Followers that proved the token, to hear where devices reach this computer. */
	private readonly agents = new Set<AgentPeer<AgentSocketData>>();
	/** Owners whose agent passes its own approval prompts through, right now. */
	private readonly approvalOwners = new Set<Owner>();
	private stopped = false;
	/** Where sudo's module connects, while Remote Sudo is on. */
	private sudoListener?: SudoListener;
	private openingSudo = false;
	/** A device server that couldn't open (the port busy, the address gone) is tried again this often. */
	private listenRetryMs = 10_000;
	private lastBindAt = 0;
	readonly push: PushNotifier;
	deviceError?: string;

	private constructor(
		private readonly state: HostState,
		private readonly signer: Signer,
		pushSender: SenderFactory | undefined,
		timing: Timing,
		launcher: TerminalHost,
		private readonly system: SudoSystem,
	) {
		// Read afresh: `/pager listen` in another window may have changed it since this one started.
		this.listenSetting = state.listenSetting();
		this.currentPlan = listenPlan({ listen: this.listenSetting, port: state.config.port });
		this.push = new PushNotifier(state, pushSender, Date.now, timing.badgeDebounceMs);
		this.sessionStore = new SessionStore(state.home);
		this.gate = new PromptGate(state);
		this.projects = new ProjectStore(state.home);
		this.launches = new Launches({
			state,
			gate: this.gate,
			host: launcher,
			projects: this.projects,
			store: new LaunchStore(state.home),
			waitMs: timing.launchWaitMs,
			listed: launchId => this.listSessions().some(session => session.launchId === launchId),
		});
		for (const session of this.sessionStore.ended()) this.sessions.set(session.sessionId, { session });
	}

	/** Become the leader, or undefined when another process already is. */
	static async tryLead(
		state: HostState,
		signer: Signer,
		pushSender: SenderFactory | undefined,
		timing: Timing,
		launcher: TerminalHost = new TmuxHost(state),
		system: SudoSystem = sudoSystem(),
	): Promise<Hub | undefined> {
		const hub = new Hub(state, signer, pushSender, timing, launcher, system);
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
		await hub.bindDevices(1);
		await hub.followSudo();
		hub.pinger = setInterval(() => hub.ping(), PING_MS);
		hub.pinger.unref?.();
		hub.pruner = setInterval(() => hub.pruneSessions(), PRUNE_MS);
		hub.pruner.unref?.();
		hub.orphanTimer = setTimeout(() => hub.endOrphans(), ORPHAN_GRACE_MS);
		hub.orphanTimer.unref?.();
		hub.grantChecker = setInterval(() => {
			hub.checkGrants();
			void hub.followSudo();
		}, GRANT_CHECK_MS);
		hub.grantChecker.unref?.();
		hub.listenChecker = setInterval(() => void hub.checkListen(), timing.listenCheckMs);
		hub.listenRetryMs = timing.listenCheckMs * 5;
		hub.listenChecker.unref?.();
		return hub;
	}

	/** Where devices can reach this computer, as last worked out. */
	get plan(): ListenPlan {
		return this.currentPlan;
	}

	/**
	 * Open the device servers for the current plan, closing any open ones first. Devices that were connected
	 * reconnect on their own, at the address they paired with.
	 */
	private async bindDevices(tries: number): Promise<void> {
		this.lastBindAt = Date.now();
		for (const client of this.clients) client.close();
		this.clients.clear();
		for (const server of this.deviceServers) server.stop();
		this.deviceServers = [];
		this.deviceError = undefined;
		const { hosts } = this.currentPlan;
		if (hosts.length > 0) this.tls ??= hostCertificate(this.state.hostKey);
		const port = this.state.config.port;
		for (const hostname of hosts) {
			for (let attempt = 1; ; attempt++) {
				try {
					this.deviceServers.push(
						await serveHttp({
							hostname,
							port,
							tls: this.tls,
							idleTimeoutSeconds: 30,
							maxBodyBytes: MAX_BODY,
							fetch: (req, keepOpen, address) => this.handle(req, keepOpen, address),
						}),
					);
					break;
				} catch (error) {
					const inUse = (error as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE" || /in use/i.test(String(error));
					if (inUse && attempt < tries && hasAddress(hostname)) {
						await new Promise(resolve => setTimeout(resolve, REBIND_GAP_MS));
						continue;
					}
					this.deviceError = listenFailure(hostname, port, error);
					break;
				}
			}
		}
		if (this.stopped) {
			for (const server of this.deviceServers) server.stop();
			this.deviceServers = [];
			return;
		}
		if (hosts.length > 0 && this.deviceServers.length === 0 && !this.deviceError) this.deviceError = "Devices can't connect: Pied Pager isn't listening for them. Restart this window to try again.";
	}

	/**
	 * Follow the `listen` setting, which `/pager listen` may change from any window, and the network itself
	 * (Tailscale coming up, a new Wi-Fi address). Servers are reopened when the addresses to bind changed,
	 * and when they aren't all open: at once with `retry`, otherwise every so often. Followers hear new URLs.
	 */
	checkListen(retry = false): Promise<void> {
		this.relistening = this.relistening.then(() => this.followListen(retry)).catch(() => {});
		return this.relistening;
	}

	private async followListen(retry: boolean): Promise<void> {
		if (this.stopped) return;
		const listen = this.state.listenSetting();
		const plan = listenPlan({ listen, port: this.state.config.port });
		const before = this.currentPlan;
		const missing = this.deviceServers.length < plan.hosts.length && (retry || Date.now() - this.lastBindAt >= this.listenRetryMs);
		const rebind = !sameList(plan.hosts, before.hosts) || missing;
		const changed = listen !== this.listenSetting || !sameList(plan.urls, before.urls) || plan.note !== before.note;
		if (!rebind && !changed) return;
		this.listenSetting = listen;
		this.state.config.listen = listen;
		this.currentPlan = plan;
		const urls = this.urls;
		if (rebind) await this.bindDevices(REBIND_TRIES);
		if (this.stopped || (!changed && sameList(urls, this.urls))) return;
		const message = JSON.stringify({ type: "urls", urls: this.urls } satisfies AgentMessage);
		for (const agent of this.agents) agent.send(message);
	}

	/** Base URLs devices can use right now. */
	get urls(): string[] {
		return this.deviceServers.length > 0 ? this.currentPlan.urls : [];
	}

	stop(): void {
		this.stopped = true;
		clearInterval(this.listenChecker);
		clearInterval(this.pinger);
		clearInterval(this.pruner);
		clearTimeout(this.orphanTimer);
		clearInterval(this.grantChecker);
		this.launches.stop();
		this.push.stop();
		for (const client of this.clients) client.close();
		this.clients.clear();
		for (const server of this.deviceServers) server.stop();
		// Before the agent port goes: closing removes the socket file, which the next leader is about to make.
		this.sudoListener?.stop();
		this.sudoListener = undefined;
		this.agentServer?.stop();
		this.deviceServers = [];
		this.agentServer = undefined;
	}

	/** Record a request's latest state from its owner and tell connected devices. */
	update(request: PendingRequest, owner: Owner): void {
		const wasOpen = this.mirror.has(request.requestId);
		if (request.state === "open") {
			this.mirror.set(request.requestId, { request, owner });
			this.broadcast({ type: "request", request }, app => shows(request, app));
			this.push.opened(request, this.counts(), !wasOpen);
		} else {
			this.mirror.delete(request.requestId);
			this.rememberClosed(request.requestId, owner);
			this.broadcast({ type: "closed", request }, app => shows(request, app));
			if (wasOpen) this.push.closed(this.counts());
		}
	}

	/**
	 * An owner's agent started or stopped passing its approval prompts through. Devices that show approvals
	 * hear when that changes what this computer offers.
	 */
	setApprovals(owner: Owner, on: boolean): void {
		const before = this.approvalOwners.size > 0;
		if (on) this.approvalOwners.add(owner);
		else this.approvalOwners.delete(owner);
		if (this.approvalOwners.size > 0 !== before) this.broadcast({ type: "host", host: this.hostInfo() }, app => app.approvals);
	}

	/** How many requests are open, for badges. */
	counts(): OpenCounts {
		return openCounts(this.openRequests());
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

	/** A session's latest state from the process that owns it. */
	updateSession(session: WireSession, owner: Owner): void {
		this.sessions.set(session.sessionId, session.state === "ended" ? { session } : { session, owner });
		this.broadcast({ type: "session", session });
	}

	/** A session finished a run. One of its questions still being open means it has already paged for more. */
	finished(finish: SessionFinish): void {
		if (this.openRequests().some(request => request.origin.sessionId === finish.sessionId)) return;
		this.push.finished(finish, this.counts());
	}

	/** Every listed session: what needs attention first, then the newest. */
	listSessions(): WireSession[] {
		const rank = { waiting: 0, working: 1, resting: 2, ended: 3 } as const;
		return [...this.sessions.values()]
			.map(entry => entry.session)
			.sort((a, b) => rank[a.state] - rank[b.state] || Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
	}

	/**
	 * Sessions saved by a process that died without ending them (a crash, a killed leader). Once running
	 * processes have had time to claim theirs, the rest are ended, so they land in Home › Earlier.
	 */
	endOrphans(): void {
		for (const saved of this.sessionStore.unfinished()) {
			if (this.sessions.get(saved.sessionId)?.owner) continue;
			const ended = this.sessionStore.markEnded(saved);
			this.sessions.set(ended.sessionId, { session: ended });
			this.broadcast({ type: "session", session: ended });
		}
	}

	/** Ended sessions leave the list once their 30 days are up. */
	pruneSessions(): void {
		for (const [id, { session }] of [...this.sessions]) {
			if (session.state !== "ended" || !this.sessionStore.expired(session)) continue;
			this.sessions.delete(id);
			this.broadcast({ type: "session_closed", sessionId: id });
		}
		this.sessionStore.ended();
	}

	/** A page of a session's turns: from the process running it, or what was saved when it ended. */
	async sessionTurns(sessionId: string, before?: string): Promise<TurnsResponse | undefined> {
		const entry = this.sessions.get(sessionId);
		if (!entry) return undefined;
		const live = entry.owner ? await entry.owner.turns(sessionId, before) : undefined;
		if (live) return live;
		const saved = this.sessionStore.load(sessionId)?.turns ?? [];
		if (!before) return { sessionId, turns: saved, more: false };
		const index = saved.findIndex(turn => turn.turnId === before);
		return { sessionId, turns: index >= 0 ? saved.slice(index + 1) : [], more: false };
	}

	/**
	 * One turn with its whole prompt and reply, from the process running the session. A session that ended has
	 * only the cut turns its file kept, so it has none to give: "unknown_turn", as for a turn that isn't there.
	 */
	async sessionTurn(sessionId: string, turnId: string): Promise<TurnResponse | "unknown_session" | "unknown_turn"> {
		const entry = this.sessions.get(sessionId);
		if (!entry) return "unknown_session";
		const turn = entry.owner ? await entry.owner.turn(sessionId, turnId) : undefined;
		return turn ? { sessionId, turn } : "unknown_turn";
	}

	/** An owner went away: its open requests can no longer be answered, and its receipts are gone with it. */
	private dropOwner(owner: Owner): void {
		for (const { session, owner: entryOwner } of [...this.sessions.values()]) {
			if (entryOwner !== owner) continue;
			this.updateSession(this.sessionStore.markEnded(session), owner);
		}
		for (const { request, owner: entryOwner } of [...this.mirror.values()]) {
			if (entryOwner !== owner) continue;
			this.update({ ...request, state: "session_ended", closedAt: new Date().toISOString() }, owner);
		}
		for (const [id, entry] of [...this.closedOwners]) if (entry.owner === owner) this.closedOwners.delete(id);
		this.setApprovals(owner, false);
	}

	/** Every open request, or only those an app can show. */
	openRequests(app: Shown = EVERYTHING): PendingRequest[] {
		return [...this.mirror.values()].map(entry => entry.request).filter(request => shows(request, app));
	}

	hostInfo(): HostInfo {
		const approvals = this.approvalOwners.size > 0;
		return {
			protocol: PROTOCOL_VERSION,
			hostId: this.state.config.hostId,
			hostName: this.state.config.hostName,
			hostPublicKey: this.signer.publicKey,
			remoteApprovals: approvals,
			capabilities: [...CAPABILITIES, ...(approvals ? [APPROVALS_CAPABILITY] : []), ...(this.system.supported ? [SUDO_CAPABILITY] : [])],
		};
	}

	// --- Remote Sudo ---

	/**
	 * Listen for sudo's module exactly while Remote Sudo is on, which any window may change. With nobody
	 * listening the module finds nothing to connect to, and sudo asks for the password without a pause.
	 */
	async followSudo(): Promise<void> {
		if (this.openingSudo || this.stopped) return;
		const on = this.system.supported && this.state.sudoOn();
		if (this.sudoListener && (!on || !this.sudoListener.listening)) {
			this.sudoListener.stop();
			this.sudoListener = undefined;
		}
		if (!on || this.sudoListener) return;
		this.openingSudo = true;
		try {
			const listener = await SudoListener.open(sudoSocketPath(this.state.home), this.state.config.hostId, this.system, {
				keyId: () => this.reachableSudoKey(),
				window: pid => this.sudoWindow(pid),
			});
			if (this.stopped) listener.stop();
			else this.sudoListener = listener;
		} catch {
			// `/pager sudo status` says why; the next check tries again.
		} finally {
			this.openingSudo = false;
		}
	}

	/** What sudo was set up with, when that was for this computer's Pied Pager. */
	private installedSudo(): InstalledSudo | undefined {
		const installed = installedSudo(this.system.settingsFile, this.system.uid);
		return installed?.hostId === this.state.config.hostId && installed.socket === sudoSocketPath(this.state.home) ? installed : undefined;
	}

	private sudoStatus(device: PairedDevice): SudoStatus {
		const key = device.sudo?.key;
		return { registered: key !== undefined, on: key !== undefined && this.state.sudoOn() && this.installedSudo()?.keys.includes(keyHex(key)) === true };
	}

	/** The key of a phone sudo accepts that is connected, or that a banner can reach. */
	private reachableSudoKey(): string | undefined {
		if (!this.state.sudoOn()) return undefined;
		const ownKey = this.state.apns() !== undefined;
		const phone = this.state.devices().find(device => {
			const paged = device.push?.sudo === true && (ownKey || device.push.relay !== undefined);
			const connected = [...this.clients].some(client => client.sudo && client.deviceId === device.deviceId);
			return (paged || connected) && this.sudoStatus(device).on;
		});
		return phone && sudoKeyId(phone.sudo!.key);
	}

	/**
	 * The window that runs as `pid`. A process can hold several (each Oh My Pi subagent loads the extension
	 * for itself), so it's the one with a session on the list.
	 */
	private sudoWindow(pid: number): SudoWindow | undefined {
		for (const { session, owner } of this.sessions.values()) if (owner?.pid === pid && session.state !== "ended") return owner.sudo;
		return undefined;
	}

	/** The device registers the key it approves sudo with. Sudo accepts it only once setup ran in Terminal. */
	private async sudoKey(body: string, device: PairedDevice, time: number): Promise<Response> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const key = await provenKey(parsed, publicKey => sudoKeySigningString(this.state.config.hostId, device.deviceId, publicKey));
		if (!key || fromBase64(key)?.length !== 65) return this.respond({ error: "bad_proof" }, time, 400);
		this.state.setSudoKey(device.deviceId, key);
		const updated = this.state.device(device.deviceId);
		if (!updated) return this.respond({ error: "unpaired_device" }, time, 401);
		this.checkGrants();
		return this.respond(this.sudoStatus(updated) satisfies SudoStatus, time);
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
			this.agents.add(socket);
			socket.send(JSON.stringify({ type: "welcome", urls: this.urls, approvals: true } satisfies AgentMessage));
			return;
		}
		const owner = socket.data.owner!;
		if (message.type === "abilities") this.setApprovals(owner, message.approvals === true);
		else if (message.type === "update") this.update(message.request, owner);
		else if (message.type === "route" && typeof message.requestId === "string") this.route(message.requestId, owner);
		else if (message.type === "receipt") owner.settle(message.id, message.receipt);
		else if (message.type === "turns_page") owner.settle(message.id, message.page ?? undefined);
		else if (message.type === "turn_whole") owner.settle(message.id, message.turn ?? undefined);
		else if (message.type === "prompt_receipt" || message.type === "stop_receipt" || message.type === "model_receipt" || message.type === "compact_receipt") owner.settle(message.id, message.receipt);
		else if (message.type === "models_list") owner.settle(message.id, message.list ?? undefined);
		else if (message.type === "session" && typeof message.session?.sessionId === "string") this.updateSession(message.session, owner);
		else if (message.type === "finished" && typeof message.finish?.sessionId === "string") this.finished(message.finish);
		else if (message.type === "window" && Number.isInteger(message.pid)) owner.pid = message.pid;
		else if (message.type === "sudo_reply" && typeof message.reply?.state === "string") owner.sudoReply(message.id, message.reply);
		else if (message.type === "launch_collect" && typeof message.launchId === "string" && typeof message.sessionId === "string") {
			const handoff = this.launches.collect(message.launchId, message.sessionId) ?? null;
			socket.send(JSON.stringify({ type: "launch_handoff", id: message.id, handoff } satisfies AgentMessage));
		} else if (message.type === "launch_settled" && typeof message.launchId === "string") this.launches.settle(message.launchId, message.started === true);
	}

	private onAgentClose(socket: AgentPeer<AgentSocketData>): void {
		this.agents.delete(socket);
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

	private async handle(req: Request, keepOpen: () => void, address: string): Promise<Response> {
		const url = new URL(req.url);
		const requestTime = Number(req.headers.get("x-pp-time"));
		const time = Number.isFinite(requestTime) ? requestTime : 0;
		const route = `${req.method} ${url.pathname}`;
		const length = Number(req.headers.get("content-length") ?? 0);
		if (length > MAX_BODY) return this.respond({ error: "too_large" }, time, 413);
		const body = req.method === "GET" ? "" : await req.text();
		if (body.length > MAX_BODY) return this.respond({ error: "too_large" }, time, 413);

		if (route === "GET /v1/host") return this.respond(this.hostInfo(), time);
		if (route === "POST /v1/pair") return this.pair(body, time, address);

		const known = [
			"GET /v1/requests",
			"GET /v1/events",
			"POST /v1/answers",
			"POST /v1/pairing-codes",
			"POST /v1/push-token",
			"POST /v1/plus",
			"GET /v1/sessions",
			"POST /v1/prompt-key",
			"POST /v1/prompts",
			"GET /v1/projects",
			"POST /v1/sessions",
			...(this.system.supported ? ["POST /v1/sudo-key"] : []),
		];
		const turnsOf = req.method === "GET" ? TURNS_ROUTE.exec(url.pathname) : null;
		const turnOf = req.method === "GET" ? TURN_ROUTE.exec(url.pathname) : null;
		const stopOf = req.method === "POST" ? STOP_ROUTE.exec(url.pathname) : null;
		const endOf = req.method === "POST" ? END_ROUTE.exec(url.pathname) : null;
		const modelsOf = req.method === "GET" ? MODELS_ROUTE.exec(url.pathname) : null;
		const modelOf = req.method === "POST" ? MODEL_ROUTE.exec(url.pathname) : null;
		const compactOf = req.method === "POST" ? COMPACT_ROUTE.exec(url.pathname) : null;
		if (!known.includes(route) && !turnsOf && !turnOf && !stopOf && !endOf && !modelsOf && !modelOf && !compactOf) return this.respond({ error: "not_found" }, time, 404);

		const device = this.state.device(req.headers.get("x-pp-device") ?? "");
		if (!device) return this.respond({ error: "unpaired_device" }, time, 401);
		if (!Number.isFinite(requestTime) || Math.abs(Date.now() - requestTime) > CLOCK_SKEW_MS) {
			return this.respond({ error: "clock_skew", hostTime: Date.now() }, time, 401);
		}
		const signed = requestSigningString(req.method, url.pathname + url.search, requestTime, sha256Hex(body));
		if (!(await verify(device.publicKey, signed, req.headers.get("x-pp-signature") ?? ""))) {
			return this.respond({ error: "bad_signature" }, time, 401);
		}

		// An app that shows approval prompts or sudo asks for them; the query is signed with the rest of the path.
		const app: Shown = { approvals: url.searchParams.get(APPROVALS_QUERY) === "1", sudo: url.searchParams.get(SUDO_QUERY) === "1" };
		if (route === "GET /v1/requests") return this.respond({ host: this.hostInfo(), hostTime: Date.now(), requests: this.openRequests(app) }, time);
		if (route === "GET /v1/sessions") return this.respond({ host: this.hostInfo(), sessions: this.listSessions() } satisfies SessionsResponse, time);
		if (turnsOf) {
			let sessionId: string;
			try {
				sessionId = decodeURIComponent(turnsOf[1]!);
			} catch {
				return this.respond({ error: "bad_request" }, time, 400);
			}
			const page = await this.sessionTurns(sessionId, url.searchParams.get("before") ?? undefined);
			return page ? this.respond(page, time) : this.respond({ error: "unknown_session" }, time, 404);
		}
		if (turnOf) {
			let sessionId: string;
			let turnId: string;
			try {
				sessionId = decodeURIComponent(turnOf[1]!);
				turnId = decodeURIComponent(turnOf[2]!);
			} catch {
				return this.respond({ error: "bad_request" }, time, 400);
			}
			const whole = await this.sessionTurn(sessionId, turnId);
			return typeof whole === "string" ? this.respond({ error: whole }, time, 404) : this.respond(whole, time);
		}
		if (route === "GET /v1/events") {
			keepOpen();
			return this.events(device, requestTime, app);
		}
		if (route === "POST /v1/pairing-codes") return this.respond(this.pairingOffer(), time);
		if (route === "POST /v1/push-token") return this.pushToken(body, device, time);
		if (route === "POST /v1/plus") return this.plus(body, device, time);
		if (route === "POST /v1/prompt-key") return this.promptKey(body, device, time);
		if (route === "POST /v1/sudo-key") return this.sudoKey(body, device, time);
		if (route === "POST /v1/prompts") return this.prompt(body, device, time);
		if (stopOf) return this.stopRun(stopOf[1]!, body, device, time);
		if (route === "GET /v1/projects") return this.respond({ projects: this.projects.list().map(wireProject) } satisfies ProjectsResponse, time);
		if (route === "POST /v1/sessions") return this.launch(body, device, time);
		if (endOf) return this.endSession(endOf[1]!, body, device, time);
		if (modelsOf) return this.sessionModels(modelsOf[1]!, time);
		if (modelOf) return this.switchModel(modelOf[1]!, body, device, time);
		if (compactOf) return this.compactSession(compactOf[1]!, body, device, time);
		return this.answer(body, device, time);
	}

	// --- Sessions a device starts ---

	private async launch(body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: ReturnType<typeof parseLaunch>;
		try {
			submission = parseLaunch(JSON.parse(body));
		} catch {}
		if (!submission) return this.respond({ error: "bad_request" }, time, 400);
		return this.respond(await this.launches.launch(submission, device), time);
	}

	private async endSession(rawId: string, body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: ReturnType<typeof parseEnd>;
		try {
			submission = parseEnd(JSON.parse(body));
		} catch {}
		let sessionId: string | undefined;
		try {
			sessionId = decodeURIComponent(rawId);
		} catch {}
		if (!submission || submission.sessionId !== sessionId) return this.respond({ error: "bad_request" }, time, 400);
		const receipt: EndReceipt = await this.launches.end(submission, device, this.sessions.get(submission.sessionId)?.session);
		return this.respond(receipt, time);
	}

	// --- Models ---

	/** What a session runs on and could. Any paired device may read it; changing it takes the prompt gate. */
	private async sessionModels(rawId: string, time: number): Promise<Response> {
		let sessionId: string;
		try {
			sessionId = decodeURIComponent(rawId);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const entry = this.sessions.get(sessionId);
		if (!entry) return this.respond({ error: "unknown_session" }, time, 404);
		if (entry.session.state === "ended" || !entry.owner) return this.respond({ error: "session_ended" }, time, 409);
		// A window from before `models` leaves the thinking level off its session, and would never answer.
		if (entry.session.thinking === undefined) return this.respond({ error: "not_supported" }, time, 409);
		const list = await entry.owner.models(sessionId);
		return list ? this.respond(list, time) : this.respond({ error: "no_answer" }, time, 504);
	}

	private async switchModel(rawId: string, body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: ReturnType<typeof parseModel>;
		try {
			submission = parseModel(JSON.parse(body));
		} catch {}
		let sessionId: string | undefined;
		try {
			sessionId = decodeURIComponent(rawId);
		} catch {}
		if (!submission || submission.sessionId !== sessionId) return this.respond({ error: "bad_request" }, time, 400);
		const entry = this.sessions.get(sessionId);
		const reject = (reason: ModelRejectReason, retryAfterSeconds?: number) => {
			appendAudit(this.state.home, {
				at: new Date().toISOString(),
				kind: "model",
				deviceId: device.deviceId,
				device: device.name,
				sessionId,
				...(entry ? { project: entry.session.project } : {}),
				outcome: reason,
				...(submission.provider ? { model: `${submission.provider}/${submission.modelId}` } : {}),
				...(submission.thinking ? { thinking: submission.thinking } : {}),
			});
			return this.respond({ status: "rejected", sessionId, reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } satisfies ModelReceipt, time);
		};
		const checked = await this.gate.checkModel(submission, device);
		if ("replay" in checked) return this.respond(checked.replay, time);
		if ("reason" in checked) return reject(checked.reason, checked.retryAfterSeconds);
		if (!entry) return reject("unknown_session");
		if (entry.session.state === "ended" || !entry.owner) return reject("session_ended");
		if (entry.session.thinking === undefined) return reject("not_supported");
		this.gate.spend(device.deviceId);
		const receipt = await entry.owner.model(sessionId, {
			provider: submission.provider,
			modelId: submission.modelId,
			thinking: submission.thinking,
			deviceId: device.deviceId,
			deviceName: device.name,
		});
		// No answer in time: it may or may not have switched. Asking again for the same model is safe.
		if (!receipt) return this.respond({ error: "no_receipt" }, time, 504);
		this.gate.rememberModel(device.deviceId, submission.idempotencyKey, receipt);
		return this.respond(receipt, time);
	}

	// --- Compacting ---

	private async compactSession(rawId: string, body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: ReturnType<typeof parseCompact>;
		try {
			submission = parseCompact(JSON.parse(body));
		} catch {}
		let sessionId: string | undefined;
		try {
			sessionId = decodeURIComponent(rawId);
		} catch {}
		if (!submission || submission.sessionId !== sessionId) return this.respond({ error: "bad_request" }, time, 400);
		const entry = this.sessions.get(sessionId);
		const reject = (reason: CompactRejectReason, retryAfterSeconds?: number) => {
			appendAudit(this.state.home, {
				at: new Date().toISOString(),
				kind: "compact",
				deviceId: device.deviceId,
				device: device.name,
				sessionId,
				...(entry ? { project: entry.session.project } : {}),
				outcome: reason,
			});
			return this.respond({ status: "rejected", sessionId, reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } satisfies CompactReceipt, time);
		};
		const checked = await this.gate.checkCompact(submission, device);
		if ("replay" in checked) return this.respond(checked.replay, time);
		if ("reason" in checked) return reject(checked.reason, checked.retryAfterSeconds);
		if (!entry) return reject("unknown_session");
		if (entry.session.state === "ended" || !entry.owner) return reject("session_ended");
		// A window from before `models` can't compact for a device either, and would never answer.
		if (entry.session.thinking === undefined) return reject("not_supported");
		// What the window would say, said without asking it: a run that is going is never interrupted by this.
		if (entry.session.state !== "resting") return reject("busy");
		this.gate.spend(device.deviceId);
		const receipt = await entry.owner.compact(sessionId, { deviceId: device.deviceId, deviceName: device.name });
		// No answer in time: it may or may not have started. The session says `compacting` if it did.
		if (!receipt) return this.respond({ error: "no_receipt" }, time, 504);
		this.gate.rememberCompact(device.deviceId, submission.idempotencyKey, receipt);
		return this.respond(receipt, time);
	}

	// --- Prompts ---

	/** The device registers the key that signs its prompts. It counts only once the device is allowed here. */
	private async promptKey(body: string, device: PairedDevice, time: number): Promise<Response> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const key = await checkPromptKey(this.state.config.hostId, device.deviceId, parsed);
		if (!key || fromBase64(key)?.length !== 65) return this.respond({ error: "bad_proof" }, time, 400);
		this.state.setPromptKey(device.deviceId, key);
		const updated = this.state.device(device.deviceId);
		if (!updated) return this.respond({ error: "unpaired_device" }, time, 401);
		const status = promptingStatus(this.state, updated);
		this.checkGrants();
		return this.respond(status satisfies PromptingStatus, time);
	}

	private async prompt(body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: PromptSubmission | undefined;
		try {
			submission = parsePrompt(JSON.parse(body));
		} catch {}
		if (!submission) return this.respond({ error: "bad_request" }, time, 400);
		const base = { sessionId: submission.sessionId, idempotencyKey: submission.idempotencyKey };
		const entry = this.sessions.get(submission.sessionId);
		const reject = (reason: PromptRejectReason, retryAfterSeconds?: number) => {
			appendAudit(this.state.home, {
				at: new Date().toISOString(),
				kind: "prompt",
				deviceId: device.deviceId,
				device: device.name,
				sessionId: submission.sessionId,
				...(entry ? { project: entry.session.project } : {}),
				deliverAs: submission.deliverAs,
				outcome: reason,
				chars: submission.text.length,
			});
			return this.respond({ status: "rejected", ...base, reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) } satisfies PromptReceipt, time);
		};
		const checked: GateResult<PromptSubmission> = await this.gate.checkPrompt(submission, device);
		if ("replay" in checked) return this.respond(checked.replay, time);
		if ("reason" in checked) return reject(checked.reason, checked.retryAfterSeconds);
		if (!entry) return reject("unknown_session");
		if (entry.session.state === "ended" || !entry.owner) return reject("session_ended");
		if (!entry.session.canPrompt) return reject("not_supported");
		if (entry.session.state === "waiting") return reject("waiting_on_question");
		this.gate.spend(device.deviceId);
		const receipt = await entry.owner.prompt(submission.sessionId, {
			text: submission.text,
			deliverAs: submission.deliverAs,
			idempotencyKey: submission.idempotencyKey,
			deviceId: device.deviceId,
			deviceName: device.name,
		});
		// No answer in time: it may or may not have gone in. A retry with the same key is safe.
		if (!receipt) return this.respond({ error: "no_receipt" }, time, 504);
		this.gate.remember(device.deviceId, receipt);
		return this.respond(receipt, time);
	}

	private async stopRun(rawId: string, body: string, device: PairedDevice, time: number): Promise<Response> {
		let submission: StopSubmission | undefined;
		try {
			submission = parseStop(JSON.parse(body));
		} catch {}
		let sessionId: string | undefined;
		try {
			sessionId = decodeURIComponent(rawId);
		} catch {}
		if (!submission || submission.sessionId !== sessionId) return this.respond({ error: "bad_request" }, time, 400);
		const checked = await this.gate.checkStop(submission, device);
		const reject = (reason: PromptRejectReason) => this.respond({ status: "rejected", sessionId: submission.sessionId, reason } satisfies StopReceipt, time);
		if ("reason" in checked) return reject(checked.reason);
		if ("replay" in checked) return reject("bad_signature");
		// A retried stop (same device and key) gets the first one's answer, so it can't end a run started since.
		const id = `${device.deviceId}\n${submission.idempotencyKey}`;
		const now = Date.now();
		for (const [key, kept] of this.stops) if (now - kept.at > STOP_KEPT_MS) this.stops.delete(key);
		let kept = this.stops.get(id);
		if (!kept) {
			kept = { at: now, receipt: this.stopOnce(submission, device) };
			this.stops.set(id, kept);
		}
		const receipt = await kept.receipt;
		if (!receipt) this.stops.delete(id);
		return receipt ? this.respond(receipt, time) : this.respond({ error: "no_receipt" }, time, 504);
	}

	private async stopOnce(submission: StopSubmission, device: PairedDevice): Promise<StopReceipt | undefined> {
		const rejected = (reason: PromptRejectReason): StopReceipt => ({ status: "rejected", sessionId: submission.sessionId, reason });
		const entry = this.sessions.get(submission.sessionId);
		if (!entry) return rejected("unknown_session");
		if (entry.session.state === "ended" || !entry.owner) return rejected("session_ended");
		if (!entry.session.canPrompt) return rejected("not_supported");
		return entry.owner.stop(submission.sessionId, { deviceId: device.deviceId, deviceName: device.name });
	}

	/** Tell each connected device when its grant to prompt, or to approve sudo, changed, from whichever window changed it. */
	checkGrants(): void {
		for (const client of [...this.clients]) {
			const device = this.state.device(client.deviceId);
			if (!device) continue;
			if (client.sudo && this.system.supported) {
				const sudo = this.sudoStatus(device);
				const now = JSON.stringify(sudo);
				if (client.sudoStatus !== now) void this.sendEvent(client, { type: "sudo", sudo });
				client.sudoStatus = now;
			}
			const prompting = promptingStatus(this.state, device);
			const text = JSON.stringify(prompting);
			if (client.prompting === undefined || client.prompting === text) {
				client.prompting = text;
				continue;
			}
			client.prompting = text;
			void this.sendEvent(client, { type: "prompting", prompting });
		}
	}

	/** The device tells this computer where APNs reaches it, or ("" token) that it wants no pushes. */
	private pushToken(body: string, device: PairedDevice, time: number): Promise<Response> {
		let registration: Partial<PushTokenRequest>;
		try {
			registration = JSON.parse(body);
		} catch {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const { token, environment, topic, relay, approvals, sudo, finished, previewKey } = registration;
		if (
			(relay !== undefined && (typeof relay !== "string" || !RELAY_CREDENTIAL.test(relay))) ||
			(previewKey !== undefined && (typeof previewKey !== "string" || !PREVIEW_KEY.test(previewKey))) ||
			(finished !== undefined && typeof finished !== "boolean") ||
			typeof token !== "string" ||
			!/^([0-9A-Fa-f]{64,200})?$/.test(token) ||
			(environment !== "development" && environment !== "production") ||
			typeof topic !== "string" ||
			!/^[A-Za-z0-9.-]{1,155}$/.test(topic)
		) {
			return this.respond({ error: "bad_request" }, time, 400);
		}
		const push = token
			? { token: token.toLowerCase(), environment, topic, ...(relay ? { relay } : {}), ...(approvals === true ? { approvals: true } : {}), ...(sudo === true ? { sudo: true } : {}), finished: finished === true, ...(previewKey ? { previewKey } : {}), updatedAt: new Date().toISOString() }
			: undefined;
		const registered = this.state.setPush(device.deviceId, push) && push !== undefined;
		const via = this.state.apns() ? "key" : push?.relay ? "relay" : null;
		return this.respond({ registered, hostReady: via !== null, via } satisfies PushTokenResponse, time);
	}

	/** The device says until when Plus is live on it. */
	private plus(body: string, device: PairedDevice, time: number): Promise<Response> {
		let until: unknown;
		try {
			until = (JSON.parse(body) as Partial<PlusRequest>).until;
		} catch {}
		const at = typeof until === "string" && until.length <= 40 ? Date.parse(until) : Number.NaN;
		if (until !== null && Number.isNaN(at)) return this.respond({ error: "bad_request" }, time, 400);
		const kept = until === null ? null : new Date(at).toISOString();
		this.state.setPlus(device.deviceId, kept);
		return this.respond({ until: kept } satisfies PlusResponse, time);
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
			keyHash: sha256Hex(fromBase64(this.signer.publicKey) ?? new Uint8Array()),
			expiresAt,
		};
	}

	private async pair(body: string, time: number, address: string): Promise<Response> {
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
		const wait = this.pairingThrottle.waitMs(address);
		if (wait > 0) return this.respond({ error: "too_many_tries" }, time, 429, { "retry-after": String(Math.ceil(wait / 1000)) });
		const normalized = normalizeCode(code);
		// The code is spent first, so a bad proof still uses it up.
		if (!this.state.consumePairingCode(normalized)) {
			this.pairingThrottle.missed(address);
			return this.respond({ error: "bad_code" }, time, 403);
		}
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

	private events(device: PairedDevice, requestTime: number, app: Shown): Response {
		let client: StreamClient | undefined;
		const stream = new ReadableStream<Uint8Array>({
			start: controller => {
				const encoder = new TextEncoder();
				let open = true;
				client = {
					deviceId: device.deviceId,
					requestTime,
					...app,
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
				const prompting = promptingStatus(this.state, device);
				client.prompting = JSON.stringify(prompting);
				const sudo = app.sudo && this.system.supported ? this.sudoStatus(device) : undefined;
				client.sudoStatus = sudo && JSON.stringify(sudo);
				void this.sendEvent(client, { type: "snapshot", host: this.hostInfo(), hostTime: Date.now(), requests: this.openRequests(app), sessions: this.listSessions(), prompting, ...(sudo ? { sudo } : {}) });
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

	/** Tell every connected device, or only the apps `to` picks. */
	private broadcast(event: HostEvent, to: (app: Shown) => boolean = () => true): void {
		for (const client of [...this.clients]) {
			if (this.revokeIfUnpaired(client)) continue;
			if (!to(client)) continue;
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
	/** This process's session, listed on devices. */
	sessions?: SessionTracker;
	/** Where sessions a device starts live; `tmux` unless a test stands in for it. */
	launcher?: TerminalHost;
	/** Tests stand in for the Mac Remote Sudo runs on. */
	sudo?: Partial<SudoSystem>;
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
	private unsubscribeSessions?: () => void;
	private unsubscribeFinishes?: () => void;
	private connecting?: Promise<void>;
	/** Why this process can neither lead nor follow until the user fixes something (a missing install). */
	private startError?: string;
	/** `/pager listen` calls waiting for the leader's new URLs. */
	private readonly urlWaiters = new Set<() => void>();
	/** Whether this process's agent passes its own approval prompts through (see {@link setApprovals}). */
	private approvals = false;
	/** Whether the leader this process follows relays approval prompts; older ones would show devices a blank card. */
	private leaderApprovals = false;
	/** Turns this window's sudos into requests. */
	private readonly desk: SudoDesk;
	/** Questions this process asked the leader it follows, waiting for their answers. */
	private readonly asked = new Map<number, (reply: unknown) => void>();
	private nextAsk = 1;

	constructor(
		private readonly state: HostState,
		private readonly book: RequestBook,
		private readonly signer: Signer,
		private readonly pushSender?: SenderFactory,
		private readonly timing: Timing = DEFAULT_TIMING,
		private readonly tracker?: SessionTracker,
		private readonly launcher?: TerminalHost,
		private readonly system: SudoSystem = sudoSystem(),
	) {
		this.desk = new SudoDesk(this.book, () => this.tracker?.sessions()[0]);
		this.localOwner = {
			submit: (submission, device) => this.book.submit(submission, device),
			turns: async (sessionId, before) => this.tracker?.turns(sessionId, before),
			turn: async (sessionId, turnId) => this.tracker?.turn(sessionId, turnId),
			prompt: async (sessionId, prompt) => this.tracker?.prompt(sessionId, prompt),
			stop: async (sessionId, device) => this.tracker?.stop(sessionId, device),
			models: async sessionId => this.tracker?.models(sessionId),
			model: async (sessionId, change) => this.tracker?.setModel(sessionId, change),
			compact: async (sessionId, device) => this.tracker?.compact(sessionId, device),
			pid: this.system.pid,
			sudo: this.desk.ask,
		};
	}

	/** Tests pass a `pushSender` that stands in for APNs, and shorter waits. */
	static async create(state: HostState, book: RequestBook, options: BridgeOptions = {}): Promise<Bridge> {
		return new Bridge(state, book, await Signer.from(state.hostKey), options.pushSender, timing(options.timing), options.sessions, options.launcher, sudoSystem(options.sudo));
	}

	/** Called when a sudo from this window was answered, ran out of time or was withdrawn. */
	onSudo(listener: (result: SudoResult) => void): void {
		this.desk.onResult = listener;
	}

	/** The hub, while this process leads (tests read it). */
	get leading(): Hub | undefined {
		return this.hub;
	}

	/** The latest push failure, when this process leads (only the leader pages devices). */
	get pushError(): string | undefined {
		return this.hub?.push.lastError;
	}

	/** Page every registered device with a test banner, from this process whether it leads or not. */
	async testPush(): Promise<DeliveryReport[]> {
		const notifier = new PushNotifier(this.state, this.pushSender, Date.now, this.timing.badgeDebounceMs);
		try {
			return await notifier.test(this.hub?.counts() ?? openCounts(this.book.open()));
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

	/** The full sha256 of the host key, for the pairing QR code. */
	get keyHash(): string {
		return sha256Hex(fromBase64(this.signer.publicKey) ?? new Uint8Array());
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

	/**
	 * Save where devices should reach this computer, for every window here, and settle once the window that
	 * serves devices follows: at once when it is this one, otherwise when the leader announces its new URLs.
	 */
	async listen(setting: string): Promise<void> {
		this.state.updateConfig({ listen: setting });
		if (this.hub) return this.hub.checkListen(true);
		if (!this.leader) return;
		await new Promise<void>(resolve => {
			const done = () => {
				clearTimeout(timer);
				this.urlWaiters.delete(done);
				resolve();
			};
			// A leader older than `urls` never says; the follower then reports what it last heard.
			const timer = setTimeout(done, this.timing.listenCheckMs * 2 + 500);
			this.urlWaiters.add(done);
		});
	}

	/** Base URLs a device can use, from whichever process leads. */
	urls(): string[] {
		return this.hub?.urls ?? this.leaderUrls ?? [];
	}

	start(): Promise<void> {
		this.unsubscribe ??= this.book.subscribe(request => this.forward(request));
		if (this.tracker) this.unsubscribeSessions ??= this.tracker.subscribe(session => this.forwardSession(session));
		if (this.tracker) this.unsubscribeFinishes ??= this.tracker.subscribeFinishes(finish => this.forwardFinish(finish));
		// Already leading or following: nothing to do. Elections happen only when neither holds.
		if (this.hub || this.socket?.readyState === WebSocket.OPEN || this.startError) return Promise.resolve();
		this.connecting ??= this.connect().finally(() => (this.connecting = undefined));
		return this.connecting;
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.retry);
		this.desk.drop();
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.unsubscribeSessions?.();
		this.unsubscribeSessions = undefined;
		this.unsubscribeFinishes?.();
		this.unsubscribeFinishes = undefined;
		this.socket?.close();
		this.socket = undefined;
		this.hub?.stop();
		this.hub = undefined;
	}

	/** The socket to the leader, once the leader proved itself. */
	private get leader(): WebSocket | undefined {
		return this.leaderUrls && this.socket?.readyState === WebSocket.OPEN ? this.socket : undefined;
	}

	/**
	 * The adapter says whether its agent passes its own approval prompts through: an Oh My Pi new enough to
	 * let an extension answer them, in a window with a terminal. Devices see the `approvals` capability while
	 * any window here does.
	 */
	setApprovals(on: boolean): void {
		if (this.approvals === on) return;
		this.approvals = on;
		this.announceApprovals();
	}

	private announceApprovals(): void {
		if (this.hub) this.hub.setApprovals(this.localOwner, this.approvals);
		else if (this.leaderApprovals) this.leader?.send(JSON.stringify({ type: "abilities", approvals: this.approvals } satisfies AgentMessage));
	}

	private forward(request: PendingRequest): void {
		if (this.hub) this.hub.update(request, this.localOwner);
		// A leader from before approvals would hand the prompt to every app as a question with nothing in it.
		else if (request.kind === "permission" && !this.leaderApprovals) return;
		else this.leader?.send(JSON.stringify({ type: "update", request } satisfies AgentMessage));
	}

	private forwardSession(session: WireSession): void {
		if (this.hub) this.hub.updateSession(session, this.localOwner);
		else this.leader?.send(JSON.stringify({ type: "session", session } satisfies AgentMessage));
	}

	/**
	 * This window was started for a device: ask whoever leads for the prompt it should begin with. Undefined
	 * when the leader doesn't know the launch (it was collected, timed out, or a new leader took over).
	 */
	async collectLaunch(launchId: string, sessionId: string): Promise<LaunchHandoff | undefined> {
		if (this.hub) return this.hub.launches.collect(launchId, sessionId);
		const leader = this.leader;
		if (!leader) return undefined;
		const id = this.nextAsk++;
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				this.asked.delete(id);
				resolve(undefined);
			}, COLLECT_TIMEOUT_MS);
			timer.unref?.();
			this.asked.set(id, reply => {
				clearTimeout(timer);
				resolve((reply as LaunchHandoff | null) ?? undefined);
			});
			leader.send(JSON.stringify({ type: "launch_collect", id, launchId, sessionId } satisfies AgentMessage));
		});
	}

	/** Tell the leader whether this window's agent took the prompt it collected. */
	settleLaunch(launchId: string, started: boolean): void {
		if (this.hub) this.hub.launches.settle(launchId, started);
		else this.leader?.send(JSON.stringify({ type: "launch_settled", launchId, started } satisfies AgentMessage));
	}

	private forwardFinish(finish: SessionFinish): void {
		if (this.hub) this.hub.finished(finish);
		else this.leader?.send(JSON.stringify({ type: "finished", finish } satisfies AgentMessage));
	}

	/** Tell a (new) leader about everything this process owns: its session, open requests, and closed ones retries may still reach. */
	private republish(): void {
		this.announceApprovals();
		if (!this.hub) this.leader?.send(JSON.stringify({ type: "window", pid: this.system.pid } satisfies AgentMessage));
		for (const session of this.tracker?.sessions() ?? []) this.forwardSession(session);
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
			hub = await Hub.tryLead(this.state, this.signer, this.pushSender, this.timing, this.launcher, this.system);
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
			/** Sudos the leader asked this window about, each with what withdraws it. */
			const sudos = new Map<number, () => void>();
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
					this.leaderApprovals = message.approvals === true;
					this.republish();
					resolve();
					return;
				}
				if (!welcomed) return;
				if (message?.type === "urls" && Array.isArray(message.urls)) {
					this.leaderUrls = message.urls.filter(url => typeof url === "string");
					for (const done of [...this.urlWaiters]) done();
					return;
				}
				if (message?.type === "launch_handoff") {
					this.asked.get(message.id)?.(message.handoff);
					this.asked.delete(message.id);
					return;
				}
				if (message?.type === "turns" && typeof message.sessionId === "string") {
					const page = this.tracker?.turns(message.sessionId, typeof message.before === "string" ? message.before : undefined) ?? null;
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "turns_page", id: message.id, page } satisfies AgentMessage));
					return;
				}
				if (message?.type === "turn" && typeof message.sessionId === "string" && typeof message.turnId === "string") {
					const turn = this.tracker?.turn(message.sessionId, message.turnId) ?? null;
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "turn_whole", id: message.id, turn } satisfies AgentMessage));
					return;
				}
				if (message?.type === "prompt" && typeof message.sessionId === "string" && message.prompt) {
					// The leader checked the grant; the device's name comes from this computer's records all the same.
					const device = this.state.device(message.prompt.deviceId);
					const receipt: PromptReceipt = device
						? ((await this.tracker?.prompt(message.sessionId, { ...message.prompt, deviceName: device.name })) ?? {
								status: "rejected",
								sessionId: message.sessionId,
								idempotencyKey: message.prompt.idempotencyKey,
								reason: "session_ended",
							})
						: { status: "rejected", sessionId: message.sessionId, idempotencyKey: message.prompt.idempotencyKey, reason: "device_not_allowed" };
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "prompt_receipt", id: message.id, receipt } satisfies AgentMessage));
					return;
				}
				if (message?.type === "stop" && typeof message.sessionId === "string") {
					const device = this.state.device(message.deviceId);
					const receipt: StopReceipt = device
						? (this.tracker?.stop(message.sessionId, { deviceId: device.deviceId, deviceName: device.name }) ?? { status: "rejected", sessionId: message.sessionId, reason: "session_ended" })
						: { status: "rejected", sessionId: message.sessionId, reason: "device_not_allowed" };
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "stop_receipt", id: message.id, receipt } satisfies AgentMessage));
					return;
				}
				if (message?.type === "sudo" && typeof message.ask?.message === "string" && typeof message.ask.keyId === "string") {
					const { id, ask } = message;
					let over = false;
					const withdraw = this.desk.ask(ask, reply => {
						if (reply.state !== "asking") {
							over = true;
							sudos.delete(id);
						}
						if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "sudo_reply", id, reply } satisfies AgentMessage));
					});
					if (!over) sudos.set(id, withdraw);
					return;
				}
				if (message?.type === "sudo_end") {
					sudos.get(message.id)?.();
					return;
				}
				if (message?.type === "models" && typeof message.sessionId === "string") {
					const list = this.tracker?.models(message.sessionId) ?? null;
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "models_list", id: message.id, list } satisfies AgentMessage));
					return;
				}
				if (message?.type === "model" && typeof message.sessionId === "string" && message.change) {
					// As for a prompt: the leader checked the grant, and the device's name comes from this computer's records.
					const device = this.state.device(message.change.deviceId);
					const receipt: ModelReceipt = device
						? ((await this.tracker?.setModel(message.sessionId, { ...message.change, deviceName: device.name })) ?? { status: "rejected", sessionId: message.sessionId, reason: "session_ended" })
						: { status: "rejected", sessionId: message.sessionId, reason: "device_not_allowed" };
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "model_receipt", id: message.id, receipt } satisfies AgentMessage));
					return;
				}
				if (message?.type === "compact" && typeof message.sessionId === "string") {
					const device = this.state.device(message.deviceId);
					const receipt: CompactReceipt = device
						? ((await this.tracker?.compact(message.sessionId, { deviceId: device.deviceId, deviceName: device.name })) ?? { status: "rejected", sessionId: message.sessionId, reason: "session_ended" })
						: { status: "rejected", sessionId: message.sessionId, reason: "device_not_allowed" };
					if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "compact_receipt", id: message.id, receipt } satisfies AgentMessage));
					return;
				}
				if (message?.type !== "submit") return;
				// Trust only this computer's own pairing records, never a device the socket describes.
				const receipt = await this.book.submit(message.submission, this.state.device(message.device?.deviceId ?? ""));
				if (socket.readyState === WebSocket.OPEN) {
					socket.send(JSON.stringify({ type: "receipt", id: message.id, receipt } satisfies AgentMessage));
				}
			};
			socket.onclose = () => {
				// The sudos it asked about hung up with it.
				for (const withdraw of [...sudos.values()]) withdraw();
				if (this.socket === socket) {
					this.socket = undefined;
					this.leaderUrls = undefined;
					this.leaderApprovals = false;
					// Whatever this process asked that leader, it won't hear now.
					for (const [id, settle] of [...this.asked]) {
						this.asked.delete(id);
						settle(null);
					}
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
