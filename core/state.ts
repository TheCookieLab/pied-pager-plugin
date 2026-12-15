/**
 * Host state on disk, shared by every agent process (Oh My Pi or Pi) on this computer: config, the host
 * key, paired devices and open pairing offers. Files are small JSON written atomically; secrets are 0600.
 *
 * Default location `~/.pied-pager` (or `~/.omp/pied-pager` where an earlier version put it), or
 * `$PIED_PAGER_HOME`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPair, normalizeCode, pairingCode, randomToken, sha256Hex, type StoredKeyPair, uuidv7 } from "./crypto";

export type ListenMode = "auto" | "tailscale" | "lan" | "loopback";

export interface HostConfig {
	hostId: string;
	/** Name devices show for this computer. */
	hostName: string;
	/** Port devices connect to. Local agent processes coordinate on `port + 1` (loopback only). */
	port: number;
	/**
	 * Where devices can reach this computer. `auto` (default) listens on the Tailscale address when
	 * there is one and on loopback only otherwise; `lan` listens on every interface; an IP address
	 * listens on that address.
	 */
	listen: ListenMode | string;
	/**
	 * Oh My Pi only, used when OMP's own `ask.timeout` cannot be read: seconds before an unanswered
	 * request is reported as expiring. 0 means never. Pi's `ask` never expires.
	 */
	answerWindowSeconds: number;
	/** Push banners show the question itself. False sends only that a question is waiting. */
	pushPreview: boolean;
	/**
	 * A small model writes each session's two-line summary when a run settles. False (`/pager summaries off`)
	 * makes no model calls: rows then show the first sentence of the agent's last reply.
	 */
	summaries: boolean;
	/**
	 * The model that writes summaries, as `provider/id`. Empty picks one: Oh My Pi's tiny role (then smol),
	 * or on Pi the cheapest model signed in for the session's provider.
	 */
	summaryModel: string;
}

/** Where APNs delivers to one device, as the app registered it. */
export interface PushRegistration {
	/** The APNs device token, hex. */
	token: string;
	/** `development` for Xcode builds (APNs sandbox), `production` for TestFlight and the App Store. */
	environment: "development" | "production";
	/** The app's bundle id, which APNs calls the topic. */
	topic: string;
	/**
	 * The device's push relay credential (`ppr1.…`), for computers without their own APNs key: App Store
	 * builds page through Pied Pager's relay, which holds the key and checks the subscription.
	 */
	relay?: string;
	updatedAt: string;
}

export interface PairedDevice {
	deviceId: string;
	name: string;
	publicKey: string;
	pairedAt: string;
	push?: PushRegistration;
}

/** An APNs auth key (`AuthKey_<keyId>.p8`) and the Apple Developer team it belongs to. */
export interface ApnsCredentials {
	teamId: string;
	keyId: string;
	/** The .p8 file's PEM text. */
	privateKey: string;
}

interface PairingOfferRecord {
	codeHash: string;
	expiresAt: string;
	attemptsLeft: number;
}

export const DEFAULT_PORT = 47474;
export const PAIRING_TTL_MS = 10 * 60 * 1000;
const PAIRING_ATTEMPTS = 5;

/**
 * One home for every harness, so a phone paired once sees questions from Oh My Pi and Pi alike. Hosts
 * set up before Pi support keep their home under `~/.omp`.
 */
export function defaultHome(): string {
	if (process.env.PIED_PAGER_HOME) return process.env.PIED_PAGER_HOME;
	const legacy = path.join(os.homedir(), ".omp", "pied-pager");
	return fs.existsSync(legacy) ? legacy : path.join(os.homedir(), ".pied-pager");
}

function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function writeJson(file: string, value: unknown, secret = false): void {
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: secret ? 0o600 : 0o644 });
	fs.renameSync(temp, file);
}

/**
 * Write `value` to `file` only if no file is there yet, and return whatever the file holds afterwards.
 * Hard-linking a finished temp file is atomic and fails when the name exists, so when several agent
 * sessions start at once they all end up with the first one's value.
 */
function createOnce<T>(file: string, value: T, read: (file: string) => T | undefined, secret = false): T {
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(temp, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: secret ? 0o600 : 0o644 });
	try {
		fs.linkSync(temp, file);
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return read(file) ?? value;
	} finally {
		fs.rmSync(temp, { force: true });
	}
}

/** A lock older than this belongs to a process that died holding it. Mutations take microseconds. */
const LOCK_STALE_MS = 5_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/**
 * Run `fn` while holding `dir`'s lock, so read-modify-write updates from different agent processes
 * never overwrite each other (a revoked device must stay revoked). `mkdir` is atomic everywhere.
 */
export function withLock<T>(dir: string, fn: () => T): T {
	const lock = path.join(dir, ".lock");
	for (let attempt = 0; ; attempt++) {
		try {
			fs.mkdirSync(lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
			} catch {}
			Atomics.wait(sleeper, 0, 0, Math.min(1 + attempt, 20));
		}
	}
	try {
		return fn();
	} finally {
		fs.rmSync(lock, { recursive: true, force: true });
	}
}

function readText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8").trim() || undefined;
	} catch {
		return undefined;
	}
}

export class HostState {
	readonly config: HostConfig;
	private devicesCache: { mtimeMs: number; devices: PairedDevice[] } | undefined;

	private constructor(
		readonly home: string,
		config: HostConfig,
		readonly hostKey: StoredKeyPair,
		readonly agentToken: string,
	) {
		this.config = config;
	}

	/** Load state, creating the folder, host id, host key and config defaults on first use. */
	static async open(home = defaultHome()): Promise<HostState> {
		fs.mkdirSync(home, { recursive: true, mode: 0o700 });
		// mkdir's mode only applies to a folder it creates; one from an older version may be world-readable.
		try {
			fs.chmodSync(home, 0o700);
		} catch {}
		const configFile = path.join(home, "config.json");
		// The first session to start picks the host id; any others started alongside adopt it.
		const stored =
			readJson<Partial<HostConfig>>(configFile) ?? createOnce<Partial<HostConfig>>(configFile, { hostId: uuidv7() }, readJson) ?? {};
		const config: HostConfig = {
			hostId: stored.hostId ?? uuidv7(),
			hostName: stored.hostName ?? os.hostname().replace(/\.local$/, ""),
			port: stored.port ?? DEFAULT_PORT,
			listen: stored.listen ?? "auto",
			answerWindowSeconds: stored.answerWindowSeconds ?? 0,
			pushPreview: stored.pushPreview ?? true,
			summaries: stored.summaries ?? true,
			summaryModel: stored.summaryModel ?? "",
		};
		if (JSON.stringify(stored) !== JSON.stringify(config)) writeJson(configFile, config);

		const keyFile = path.join(home, "host-key.json");
		let hostKey = readJson<StoredKeyPair>(keyFile);
		if (!hostKey?.privateJwk || !hostKey.publicKey) {
			const generated = await generateKeyPair();
			// A missing key is created once for every session starting now; an unreadable one is replaced.
			const now = readJson<StoredKeyPair>(keyFile);
			if (now?.privateJwk && now.publicKey) hostKey = now;
			else if (fs.existsSync(keyFile)) writeJson(keyFile, (hostKey = generated), true);
			else hostKey = createOnce(keyFile, generated, readJson<StoredKeyPair>, true);
		}

		const tokenFile = path.join(home, "agent-token");
		const agentToken = readText(tokenFile) ?? createOnce(tokenFile, randomToken(), readText, true);
		return new HostState(home, config, hostKey, agentToken);
	}

	private file(name: string): string {
		return path.join(this.home, name);
	}

	/** Whether summaries are on right now: re-read, so `/pager summaries` in one window reaches them all. */
	summariesOn(): boolean {
		return readJson<Partial<HostConfig>>(this.file("config.json"))?.summaries ?? this.config.summaries;
	}

	/** The configured summary model, re-read like {@link summariesOn}. */
	summaryModel(): string {
		return readJson<Partial<HostConfig>>(this.file("config.json"))?.summaryModel ?? this.config.summaryModel;
	}

	/** Change config settings for every window on this computer. */
	updateConfig(change: Partial<Pick<HostConfig, "summaries" | "summaryModel">>): void {
		withLock(this.home, () => {
			const file = this.file("config.json");
			const stored = readJson<Partial<HostConfig>>(file) ?? {};
			writeJson(file, { ...stored, ...change });
		});
		Object.assign(this.config, change);
	}

	/** Paired devices, re-read whenever another process changed the file (pairing, revoking). */
	devices(): PairedDevice[] {
		const file = this.file("devices.json");
		let mtimeMs = -1;
		try {
			mtimeMs = fs.statSync(file).mtimeMs;
		} catch {}
		if (this.devicesCache?.mtimeMs !== mtimeMs) {
			const devices = readJson<{ devices?: PairedDevice[] }>(file)?.devices ?? [];
			this.devicesCache = { mtimeMs, devices };
		}
		return this.devicesCache.devices;
	}

	device(deviceId: string): PairedDevice | undefined {
		return this.devices().find(device => device.deviceId === deviceId);
	}

	/** Change the device list under the lock, starting from what is on disk now (never a cached copy). */
	private updateDevices<T>(change: (devices: PairedDevice[]) => { devices?: PairedDevice[]; result: T }): T {
		return withLock(this.home, () => {
			const file = this.file("devices.json");
			const { devices, result } = change(readJson<{ devices?: PairedDevice[] }>(file)?.devices ?? []);
			// Device keys, push tokens and relay credentials: for this user only.
			if (devices) writeJson(file, { devices }, true);
			this.devicesCache = undefined;
			return result;
		});
	}

	addDevice(device: PairedDevice): void {
		this.updateDevices(devices => ({
			devices: [...devices.filter(existing => existing.deviceId !== device.deviceId), device],
			result: undefined,
		}));
	}

	/**
	 * Set or clear where pushes for a device go. With `ifToken`, only a device still registered with that
	 * token (and, with `ifRelay`, that relay credential) changes, so dropping a dead one never clobbers a fresh
	 * one. Returns whether the device exists.
	 */
	setPush(deviceId: string, push: PushRegistration | undefined, ifToken?: string, ifRelay?: string): boolean {
		return this.updateDevices(devices => {
			const device = devices.find(existing => existing.deviceId === deviceId);
			const stale = (ifToken !== undefined && device?.push?.token !== ifToken) || (ifRelay !== undefined && device?.push?.relay !== ifRelay);
			if (!device || stale) return { result: device !== undefined };
			const { push: _old, ...rest } = device;
			return { devices: devices.map(existing => (existing === device ? { ...rest, ...(push ? { push } : {}) } : existing)), result: true };
		});
	}

	/** The APNs key, once `/pager push setup` stored one. Read fresh, so every agent window sees a new key. */
	apns(): ApnsCredentials | undefined {
		const stored = readJson<Partial<ApnsCredentials>>(this.file("apns.json"));
		return stored?.teamId && stored.keyId && stored.privateKey ? (stored as ApnsCredentials) : undefined;
	}

	saveApns(credentials: ApnsCredentials): void {
		writeJson(this.file("apns.json"), credentials, true);
	}

	/**
	 * Remove devices matching `query`: a device id, an id prefix, or a name (case-insensitive).
	 * Returns what was removed; nothing when the query is ambiguous between different names.
	 */
	revoke(query: string): PairedDevice[] {
		const needle = query.trim().toLowerCase();
		if (!needle) return [];
		return this.updateDevices(devices => {
			const matches = devices.filter(
				device => device.deviceId.toLowerCase().startsWith(needle) || device.name.toLowerCase() === needle,
			);
			if (matches.length === 0) return { result: [] };
			return { devices: devices.filter(device => !matches.includes(device)), result: matches };
		});
	}

	/** Create a one-time pairing code. Only its hash is stored. */
	createPairingCode(now = Date.now()): { code: string; expiresAt: string } {
		const code = pairingCode();
		const expiresAt = new Date(now + PAIRING_TTL_MS).toISOString();
		withLock(this.home, () => {
			const offers = this.liveOffers(now);
			offers.push({ codeHash: sha256Hex(`${this.config.hostId}:${code}`), expiresAt, attemptsLeft: PAIRING_ATTEMPTS });
			writeJson(this.file("pairing.json"), { offers }, true);
		});
		return { code, expiresAt };
	}

	private liveOffers(now: number): PairingOfferRecord[] {
		const offers = readJson<{ offers?: PairingOfferRecord[] }>(this.file("pairing.json"))?.offers ?? [];
		return offers.filter(offer => Date.parse(offer.expiresAt) > now && offer.attemptsLeft > 0);
	}

	/**
	 * Use up a pairing code. A wrong code costs every open offer an attempt, so guessing burns the
	 * codes long before it could succeed.
	 */
	consumePairingCode(code: string, now = Date.now()): boolean {
		const codeHash = sha256Hex(`${this.config.hostId}:${normalizeCode(code)}`);
		return withLock(this.home, () => {
			const offers = this.liveOffers(now);
			const match = offers.find(offer => offer.codeHash === codeHash);
			const remaining = match
				? offers.filter(offer => offer !== match)
				: offers.map(offer => ({ ...offer, attemptsLeft: offer.attemptsLeft - 1 })).filter(offer => offer.attemptsLeft > 0);
			writeJson(this.file("pairing.json"), { offers: remaining }, true);
			return match !== undefined;
		});
	}
}
