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
import { UPDATE_MODES, type UpdateMode } from "./update";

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
	 * listens on that address. `/pager listen` sets it, and the window serving devices follows within seconds.
	 */
	listen: ListenMode | string;
	/**
	 * Oh My Pi only, used when OMP's own `ask.timeout` cannot be read: seconds before an unanswered
	 * request is reported as expiring. 0 means never. Pi's `ask` never expires.
	 */
	answerWindowSeconds: number;
	/** Push banners show the question itself. False sends only that a question is waiting. */
	pushPreview: boolean;
	/** Runs at least this long send a banner when they finish, to devices that want those. 0 turns them off here. */
	finishBannerSeconds: number;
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
	/**
	 * Devices allowed with `/pager allow` may send prompts. Off by default: a prompt has the full power of
	 * one typed here. `/pager prompts off` stops every device at once without forgetting who was allowed.
	 */
	prompts: boolean;
	/**
	 * Sudo in an agent's step may ask the iPhone (`/pager sudo setup`). Off by default. Turning it on here is not
	 * enough: sudo itself accepts nothing until the setup command ran in Terminal.
	 */
	sudo: boolean;
	/**
	 * Keeping the npm install current (`/pager update`): `auto` (default) installs new versions, `notify`
	 * only says they exist, `off` never asks npm. A source checkout never updates itself.
	 */
	updates: UpdateMode;
	/**
	 * How to start an agent for a session a device asks for, when its command (`omp`, `pi`) isn't on `PATH` or
	 * needs arguments: the command and its arguments, each its own string. Left out, the command is looked up
	 * on `PATH`.
	 */
	launchCommands?: Partial<Record<"omp" | "pi", string[]>>;
}

/** The start commands in `value` that are a list of non-empty strings; undefined when none is. */
function launchCommandsOf(value: unknown): HostConfig["launchCommands"] {
	if (!value || typeof value !== "object") return undefined;
	const kept: NonNullable<HostConfig["launchCommands"]> = {};
	for (const agent of ["omp", "pi"] as const) {
		const command = (value as Record<string, unknown>)[agent];
		if (Array.isArray(command) && command.length > 0 && command.every(part => typeof part === "string" && part.length > 0)) kept[agent] = command;
	}
	return Object.keys(kept).length > 0 ? kept : undefined;
}

/** A device's standing to send prompts (beyond pairing, which only reads and answers). */
export interface PromptGrant {
	/** The device's prompt key (base64 x9.63), which signs only after Face ID. */
	key?: string;
	keyAt?: string;
	/** Allowed at the computer with `/pager allow`. */
	allowed?: boolean;
	allowedAt?: string;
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
	/**
	 * The app on this device shows approval prompts. Only those are paged for one and count it on their badge;
	 * an older app would open to nothing.
	 */
	approvals?: boolean;
	/** The app on this device approves sudo; as with `approvals`, only those are paged for it and count it. */
	sudo?: boolean;
	/** The device wants a banner when a run finishes. Apps from before those never say so, and get none. */
	finished?: boolean;
	/**
	 * The key (base64, 32 bytes) the device made for this pairing, so banners that go through the relay can
	 * carry their words sealed (`./preview`). Only this computer and that device hold it.
	 */
	previewKey?: string;
	updatedAt: string;
}

export interface PairedDevice {
	deviceId: string;
	name: string;
	publicKey: string;
	pairedAt: string;
	push?: PushRegistration;
	/** Pairing again replaces the whole record, so it drops this too. */
	prompts?: PromptGrant;
	/** The key this device signs sudo approvals with. Sudo accepts it only once setup installed it. */
	sudo?: { key: string; keyAt: string };
	/** Plus is live on this device until then, as its app last said. */
	plusUntil?: string;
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
	/** Versions before 0.10 sharing this folder drop an offer without it. Nothing here counts it down any more. */
	attemptsLeft: number;
}

export const DEFAULT_PORT = 47474;
export const DEFAULT_FINISH_BANNER_SECONDS = 30;

/**
 * The settings a person can change: every key of `config.json` but the computer's own id, and `sudo`. That one
 * follows what `/pager sudo` installed, so `/pager reset` must not turn it off and leave the rest behind.
 */
export type Settings = Omit<HostConfig, "hostId" | "sudo">;
export type SettingKey = keyof Settings;

/**
 * Settings a running window keeps as it loaded them: its servers are already open on the port, and its
 * questions already carry the name. A change to one reaches a window when it restarts; every other
 * setting is read again each time it's used.
 */
export const RESTART_SETTINGS: readonly SettingKey[] = ["hostName", "port", "answerWindowSeconds"];

/** What each setting is until someone changes it. The name is this computer's own. */
export function defaultSettings(): Settings {
	return {
		hostName: os.hostname().replace(/\.local$/, ""),
		port: DEFAULT_PORT,
		listen: "auto",
		answerWindowSeconds: 0,
		pushPreview: true,
		finishBannerSeconds: DEFAULT_FINISH_BANNER_SECONDS,
		summaries: true,
		summaryModel: "",
		prompts: false,
		updates: "auto",
	};
}

/** The settings in `stored`, with the default wherever it has none. */
function settingsOf(stored: Partial<HostConfig>): Settings {
	const defaults = defaultSettings();
	const settings: Settings = {
		hostName: stored.hostName ?? defaults.hostName,
		port: stored.port ?? defaults.port,
		listen: stored.listen ?? defaults.listen,
		answerWindowSeconds: stored.answerWindowSeconds ?? defaults.answerWindowSeconds,
		pushPreview: stored.pushPreview ?? defaults.pushPreview,
		finishBannerSeconds: stored.finishBannerSeconds ?? defaults.finishBannerSeconds,
		summaries: stored.summaries ?? defaults.summaries,
		summaryModel: stored.summaryModel ?? defaults.summaryModel,
		prompts: stored.prompts ?? defaults.prompts,
		updates: UPDATE_MODES.includes(stored.updates as UpdateMode) ? (stored.updates as UpdateMode) : defaults.updates,
	};
	const launchCommands = launchCommandsOf(stored.launchCommands);
	if (launchCommands) settings.launchCommands = launchCommands;
	return settings;
}

export const PAIRING_TTL_MS = 10 * 60 * 1000;
const LEGACY_PAIRING_ATTEMPTS = 5;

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
	private devicesCache: { stamp: string; devices: PairedDevice[] } | undefined;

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
		const config: HostConfig = { hostId: stored.hostId ?? uuidv7(), sudo: stored.sudo ?? false, ...settingsOf(stored) };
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

	/** Whether prompts from devices are on right now, re-read like {@link summariesOn}. */
	promptsOn(): boolean {
		return readJson<Partial<HostConfig>>(this.file("config.json"))?.prompts ?? this.config.prompts;
	}

	/** Whether Remote Sudo is on right now, re-read like {@link summariesOn}. */
	sudoOn(): boolean {
		return (readJson<Partial<HostConfig>>(this.file("config.json"))?.sudo ?? this.config.sudo) === true;
	}

	/** How long a run must last for a finish banner (0: never), re-read like {@link summariesOn}. */
	finishBannerSeconds(): number {
		const seconds = readJson<Partial<HostConfig>>(this.file("config.json"))?.finishBannerSeconds ?? this.config.finishBannerSeconds;
		return Number.isFinite(seconds) ? seconds : DEFAULT_FINISH_BANNER_SECONDS;
	}

	/** The update mode, re-read like {@link summariesOn}. */
	updatesMode(): UpdateMode {
		const stored = readJson<Partial<HostConfig>>(this.file("config.json"))?.updates;
		return stored && UPDATE_MODES.includes(stored) ? stored : this.config.updates;
	}

	/** The configured command that starts `agent` for a device, re-read like {@link summariesOn}; undefined to look it up on `PATH`. */
	launchCommand(agent: "omp" | "pi"): string[] | undefined {
		const stored = readJson<Partial<HostConfig>>(this.file("config.json"));
		return launchCommandsOf(stored ? stored.launchCommands : this.config.launchCommands)?.[agent];
	}

	/** Where devices should reach this computer right now, re-read like {@link summariesOn}: `/pager listen` may run in any window. */
	listenSetting(): string {
		return readJson<Partial<HostConfig>>(this.file("config.json"))?.listen ?? this.config.listen;
	}

	/**
	 * True once per computer, for whichever window asks first, and false ever after: the moment to say hello.
	 * Creating the file is the claim, so windows that start together can't both win it.
	 */
	claimWelcome(): boolean {
		try {
			fs.writeFileSync(this.file("welcomed"), `${new Date().toISOString()}\n`, { flag: "wx" });
			return true;
		} catch {
			return false;
		}
	}

	/** Whether banners carry the question's words, re-read like {@link summariesOn}: the window that pages may not be the one that changed it. */
	pushPreview(): boolean {
		return readJson<Partial<HostConfig>>(this.file("config.json"))?.pushPreview ?? this.config.pushPreview;
	}

	/** Every setting as `config.json` holds it right now, whichever window last changed it. */
	settings(): Settings {
		return settingsOf(readJson<Partial<HostConfig>>(this.file("config.json")) ?? this.config);
	}

	/**
	 * Put settings back to their defaults, for every window on this computer. Paired devices, what each may
	 * do, and this computer's id and keys are not settings, and stay.
	 */
	resetSettings(keys: readonly SettingKey[]): void {
		const defaults: Partial<Settings> = defaultSettings();
		const reset = (config: Partial<HostConfig>, key: SettingKey) => {
			if (key in defaults) Object.assign(config, { [key]: defaults[key] });
			else delete config[key];
		};
		withLock(this.home, () => {
			const file = this.file("config.json");
			const stored = readJson<Partial<HostConfig>>(file) ?? {};
			for (const key of keys) reset(stored, key);
			writeJson(file, stored);
		});
		// This window goes on serving under the name and port it started with.
		for (const key of keys) if (!RESTART_SETTINGS.includes(key)) reset(this.config, key);
	}

	/** Change config settings for every window on this computer. */
	updateConfig(change: Partial<Pick<HostConfig, "summaries" | "summaryModel" | "prompts" | "sudo" | "listen" | "updates" | "pushPreview">>): void {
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
		// Every write renames a new file into place, so its inode changes even within one clock tick.
		let stamp = "none";
		try {
			const stat = fs.statSync(file);
			stamp = `${stat.mtimeMs}:${stat.ino}:${stat.size}`;
		} catch {}
		if (this.devicesCache?.stamp !== stamp) {
			const devices = readJson<{ devices?: PairedDevice[] }>(file)?.devices ?? [];
			this.devicesCache = { stamp, devices };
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

	/** Remember until when Plus is live on a device; null forgets it. Returns whether the device exists. */
	setPlus(deviceId: string, until: string | null): boolean {
		return this.updateDevices(devices => {
			const device = devices.find(existing => existing.deviceId === deviceId);
			if (!device || (device.plusUntil ?? null) === until) return { result: device !== undefined };
			const { plusUntil: _old, ...rest } = device;
			return { devices: devices.map(existing => (existing === device ? { ...rest, ...(until ? { plusUntil: until } : {}) } : existing)), result: true };
		});
	}

	/** Whether Plus is live on any paired device. */
	plusLive(now = Date.now()): boolean {
		return this.devices().some(device => device.plusUntil !== undefined && Date.parse(device.plusUntil) > now);
	}

	/**
	 * Store the key a device signs its prompts with. A different key than the one stored drops the device's
	 * allowance, so whoever swaps the key has to be allowed at the computer again. Returns the device's grant,
	 * or undefined when the device isn't paired.
	 */
	setPromptKey(deviceId: string, key: string): PromptGrant | undefined {
		return this.updateDevices(devices => {
			const device = devices.find(existing => existing.deviceId === deviceId);
			if (!device) return { result: undefined };
			if (device.prompts?.key === key) return { result: device.prompts };
			const replaced = device.prompts?.key !== undefined;
			const prompts: PromptGrant = {
				...(replaced ? {} : device.prompts),
				key,
				keyAt: new Date().toISOString(),
			};
			if (replaced) delete prompts.allowed;
			return { devices: devices.map(existing => (existing === device ? { ...device, prompts } : existing)), result: prompts };
		});
	}

	/** Store the key a device signs sudo approvals with. Returns whether the device is paired. */
	setSudoKey(deviceId: string, key: string): boolean {
		return this.updateDevices(devices => {
			const device = devices.find(existing => existing.deviceId === deviceId);
			if (!device || device.sudo?.key === key) return { result: device !== undefined };
			const sudo = { key, keyAt: new Date().toISOString() };
			return { devices: devices.map(existing => (existing === device ? { ...device, sudo } : existing)), result: true };
		});
	}

	/**
	 * Allow or stop devices matching `query` sending prompts: a device id or its unique start, or a name.
	 * Allowing changes exactly one device: device names and ids are chosen by whoever pairs, so a query that
	 * fits several (a second device named like yours, say) changes nothing and returns them as `ambiguous`,
	 * to be told apart by id. Disallowing changes every match.
	 */
	allowPrompts(query: string, allowed: boolean): { changed: PairedDevice[]; ambiguous: PairedDevice[] } {
		type Result = { changed: PairedDevice[]; ambiguous: PairedDevice[] };
		return this.updateDevices<Result>(devices => {
			const matches = matchDevices(devices, query);
			if (matches.length === 0) return { result: { changed: [], ambiguous: [] } };
			if (allowed && matches.length > 1) return { result: { changed: [], ambiguous: matches } };
			const at = new Date().toISOString();
			const changed = devices.map(device => {
				if (!matches.includes(device)) return device;
				const { allowed: _was, allowedAt: _at, ...rest } = device.prompts ?? {};
				return { ...device, prompts: allowed ? { ...rest, allowed: true, allowedAt: at } : rest };
			});
			return {
				devices: changed,
				result: { changed: changed.filter(device => matches.some(match => match.deviceId === device.deviceId)), ambiguous: [] },
			};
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
		return this.updateDevices(devices => {
			const matches = matchDevices(devices, query);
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
			offers.push({ codeHash: sha256Hex(`${this.config.hostId}:${code}`), expiresAt, attemptsLeft: LEGACY_PAIRING_ATTEMPTS });
			writeJson(this.file("pairing.json"), { offers }, true);
		});
		return { code, expiresAt };
	}

	/** Make a pairing code stop working at once. A code that was used or ran out is already gone. */
	cancelPairingCode(code: string, now = Date.now()): void {
		const codeHash = sha256Hex(`${this.config.hostId}:${normalizeCode(code)}`);
		withLock(this.home, () => {
			const offers = this.liveOffers(now);
			const remaining = offers.filter(offer => offer.codeHash !== codeHash);
			if (remaining.length !== offers.length) writeJson(this.file("pairing.json"), { offers: remaining }, true);
		});
	}

	/** Whether a pairing code still waits to be used: false once a device paired with it, or it ran out or was cancelled. */
	pairingCodeIsLive(code: string, now = Date.now()): boolean {
		const codeHash = sha256Hex(`${this.config.hostId}:${normalizeCode(code)}`);
		return this.liveOffers(now).some(offer => offer.codeHash === codeHash);
	}

	private liveOffers(now: number): PairingOfferRecord[] {
		const offers = readJson<{ offers?: PairingOfferRecord[] }>(this.file("pairing.json"))?.offers ?? [];
		return offers.filter(offer => Date.parse(offer.expiresAt) > now);
	}

	/**
	 * Use up a pairing code. A wrong code changes nothing here: `PairingThrottle` slows whoever sent it, so
	 * nobody else on the network can spoil a code that is still waiting to be scanned.
	 */
	consumePairingCode(code: string, now = Date.now()): boolean {
		const codeHash = sha256Hex(`${this.config.hostId}:${normalizeCode(code)}`);
		return withLock(this.home, () => {
			const offers = this.liveOffers(now);
			const match = offers.find(offer => offer.codeHash === codeHash);
			if (!match) return false;
			writeJson(this.file("pairing.json"), { offers: offers.filter(offer => offer !== match) }, true);
			return true;
		});
	}
}

/**
 * The paired devices `query` names: an exact device id; a name with an id prefix, as `deviceLabel` writes it
 * (`iPhone (3f2a91c0)`); or else a name (any case) or an id prefix.
 */
export function matchDevices(devices: readonly PairedDevice[], query: string): PairedDevice[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const exactId = devices.filter(device => device.deviceId.toLowerCase() === needle);
	if (exactId.length > 0) return exactId;
	const labelled = /^(.*\S)\s*\(([0-9a-f-]{4,})\)$/.exec(needle);
	if (labelled) {
		const [, name, prefix] = labelled;
		return devices.filter(device => device.name.toLowerCase() === name && device.deviceId.toLowerCase().startsWith(prefix!));
	}
	return devices.filter(device => device.deviceId.toLowerCase().startsWith(needle) || device.name.toLowerCase() === needle);
}

/**
 * A device's name, with the start of its id after it when another paired device shares the name: 8 characters,
 * or as many as it takes to tell them apart.
 */
export function deviceLabel(device: PairedDevice, devices: readonly PairedDevice[]): string {
	const name = device.name.toLowerCase();
	const twins = devices.filter(other => other.deviceId !== device.deviceId && other.name.toLowerCase() === name);
	if (twins.length === 0) return device.name;
	const id = device.deviceId.toLowerCase();
	let length = 8;
	while (length < id.length && twins.some(twin => twin.deviceId.toLowerCase().startsWith(id.slice(0, length)))) length++;
	return `${device.name} (${device.deviceId.slice(0, length)})`;
}
