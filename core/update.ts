/**
 * Keeping Pied Pager current. Neither harness updates npm plugins on its own: Oh My Pi's auto-update
 * covers marketplace plugins only, and Pi only says that updates exist. So each agent window, a few
 * seconds after it starts, asks npm for the latest version (at most every few hours across all windows)
 * and, in `auto` mode, installs it through the harness's own CLI. The new code loads when a window restarts.
 *
 * A source checkout never updates itself: `git pull` and `setup.sh` do that.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "pied-pager";
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;

/** `auto` installs new versions, `notify` says they exist, `off` never asks npm. */
export type UpdateMode = "auto" | "notify" | "off";
export const UPDATE_MODES: readonly UpdateMode[] = ["auto", "notify", "off"];

export type Harness = "omp" | "pi";

/** How long one npm answer serves every window on this computer. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
/** An install lock older than this belongs to an install that died. */
const INSTALL_STALE_MS = 10 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;

/** The folder this package runs from: `plugin/` in a checkout, `…/node_modules/pied-pager` when installed. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The version in `package.json` under `root`, read now (an install in another window changes it). */
export function versionOnDisk(root = PACKAGE_ROOT): string | undefined {
	try {
		const version = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version?: unknown }).version;
		return typeof version === "string" ? version : undefined;
	} catch {
		return undefined;
	}
}

/** Installed from npm (somewhere under a `node_modules`), as opposed to a checkout or a local path. */
export function isPackageInstall(root = PACKAGE_ROOT): boolean {
	return root.split(/[\\/]/).includes("node_modules");
}

/** `a` is a newer release than `b`. Pre-releases (`0.0.0-stage`) never count as newer. */
export function isNewer(a: string, b: string): boolean {
	const parse = (version: string) => /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version.trim());
	const left = parse(a);
	const right = parse(b);
	if (!left || !right || left[4]) return false;
	for (let i = 1; i <= 3; i++) {
		const diff = Number(left[i]) - Number(right[i]);
		if (diff !== 0) return diff > 0;
	}
	// Same numbers: a release is newer than a pre-release of it.
	return Boolean(right[4]);
}

/** The shell command that updates Pied Pager by hand, as the README gives it. */
export function manualCommand(harness: Harness): string {
	return harness === "omp" ? `omp plugin upgrade ${PACKAGE_NAME}` : `pi update npm:${PACKAGE_NAME}`;
}

/** What restarting looks like in each harness. */
export function restartHint(harness: Harness): string {
	return harness === "omp" ? "Restart your Oh My Pi windows to load it." : "Run /reload (or restart Pi) to load it.";
}

/**
 * The harness's own executable and the arguments that update this package. The running agent is the
 * surest way to find it: a compiled binary is `process.execPath` itself; a script run by Node.js or Bun
 * is `process.execPath` plus `process.argv[1]`. `pi` is often not on PATH, so PATH is the last resort.
 */
export function updateCommand(harness: Harness, argv = process.argv, execPath = process.execPath): string[] {
	const args = harness === "omp" ? ["plugin", "upgrade", PACKAGE_NAME] : ["update", `npm:${PACKAGE_NAME}`];
	const self = path.basename(execPath).replace(/\.exe$/i, "").toLowerCase();
	if (self === harness) return [execPath, ...args];
	const script = argv[1];
	if ((self === "node" || self === "bun") && script && fs.existsSync(script)) return [execPath, script, ...args];
	return [harness, ...args];
}

export interface CheckResult {
	/** The version this window runs. */
	running: string;
	/** The version on disk now; newer than `running` once another window (or an install here) updated it. */
	installed: string;
	/** npm's latest, or undefined when npm couldn't be asked. */
	latest?: string;
	/** Why npm couldn't be asked. */
	error?: string;
}

export interface InstallResult {
	ok: boolean;
	/** The version on disk afterwards. */
	version?: string;
	/** The harness's own words when it failed. */
	output?: string;
}

export interface UpdaterOptions {
	harness: Harness;
	/** Where the check's cache and the install lock live: the host state folder. */
	home: string;
	/** The update mode, re-read each time so `/pager update off` in one window reaches all of them. */
	mode: () => UpdateMode;
	root?: string;
	/** Asks npm for the latest version. */
	fetchLatest?: () => Promise<string>;
	/** Runs the harness's update command; resolves with its exit code and output. */
	run?: (command: string[]) => Promise<{ code: number; output: string }>;
	now?: () => number;
	env?: NodeJS.ProcessEnv;
}

interface CheckCache {
	checkedAt: number;
	latest: string;
	/**
	 * The last automatic install that failed, by install folder (Oh My Pi and Pi each have their own copy),
	 * so windows don't retry it on every start.
	 */
	failed?: Record<string, { version: string; at: number }>;
}

async function fetchLatestFromNpm(): Promise<string> {
	const response = await fetch(REGISTRY_URL, {
		headers: { accept: "application/json" },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`npm answered ${response.status}`);
	const version = ((await response.json()) as { version?: unknown }).version;
	if (typeof version !== "string") throw new Error("npm sent no version");
	return version;
}

function runCommand(command: string[]): Promise<{ code: number; output: string }> {
	return new Promise(resolve => {
		let output = "";
		let child: ReturnType<typeof spawn>;
		try {
			// Never the terminal's own streams: the agent's UI owns them.
			child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		} catch (error) {
			resolve({ code: -1, output: error instanceof Error ? error.message : String(error) });
			return;
		}
		const collect = (chunk: Buffer) => {
			output = (output + chunk.toString()).slice(-4000);
		};
		child.stdout?.on("data", collect);
		child.stderr?.on("data", collect);
		const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS);
		timer.unref?.();
		child.on("error", error => {
			clearTimeout(timer);
			resolve({ code: -1, output: `${output}${error.message}` });
		});
		child.on("close", code => {
			clearTimeout(timer);
			resolve({ code: code ?? -1, output });
		});
	});
}

export class Updater {
	readonly harness: Harness;
	readonly root: string;
	/** The version this window loaded. */
	readonly running: string;
	private readonly options: UpdaterOptions;
	private startupDone = false;

	constructor(options: UpdaterOptions) {
		this.options = options;
		this.harness = options.harness;
		this.root = options.root ?? PACKAGE_ROOT;
		this.running = versionOnDisk(this.root) ?? "0.0.0";
	}

	/** Updates apply only to an npm install; a checkout updates with git. */
	get managed(): boolean {
		return isPackageInstall(this.root);
	}

	mode(): UpdateMode {
		return this.options.mode();
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private cacheFile(): string {
		return path.join(this.options.home, "update-check.json");
	}

	private readCache(): CheckCache | undefined {
		try {
			const cache = JSON.parse(fs.readFileSync(this.cacheFile(), "utf8")) as Partial<CheckCache>;
			return typeof cache.checkedAt === "number" && typeof cache.latest === "string" ? (cache as CheckCache) : undefined;
		} catch {
			return undefined;
		}
	}

	private writeCache(cache: CheckCache): void {
		const file = this.cacheFile();
		const temp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(temp, `${JSON.stringify(cache)}\n`);
		fs.renameSync(temp, file);
	}

	/** The latest version npm gave within the last few hours, if any window asked. */
	cachedLatest(): string | undefined {
		return this.readCache()?.latest;
	}

	/** Ask npm, unless a window here asked within the last few hours (`force` asks anyway). */
	async check(force = false): Promise<CheckResult> {
		const installed = versionOnDisk(this.root) ?? this.running;
		const cache = this.readCache();
		if (!force && cache && this.now() - cache.checkedAt < CHECK_EVERY_MS) return { running: this.running, installed, latest: cache.latest };
		try {
			const latest = await (this.options.fetchLatest ?? fetchLatestFromNpm)();
			this.writeCache({ ...this.readCache(), checkedAt: this.now(), latest });
			return { running: this.running, installed, latest };
		} catch (error) {
			return { running: this.running, installed, latest: cache?.latest, error: error instanceof Error ? error.message : String(error) };
		}
	}

	/**
	 * Install the latest version through the harness. One window at a time: a second one finds the lock
	 * and reports `busy` instead of running a second install into the same folder.
	 */
	async install(): Promise<InstallResult | "busy"> {
		const lock = path.join(this.options.home, "update.lock");
		try {
			fs.mkdirSync(lock);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				stale = this.now() - fs.statSync(lock).mtimeMs > INSTALL_STALE_MS;
			} catch {}
			if (!stale) return "busy";
			fs.rmSync(lock, { recursive: true, force: true });
			fs.mkdirSync(lock);
		}
		try {
			const { code, output } = await (this.options.run ?? runCommand)(updateCommand(this.harness));
			const version = versionOnDisk(this.root);
			return code === 0 ? { ok: true, version } : { ok: false, version, output: output.trim() };
		} finally {
			fs.rmSync(lock, { recursive: true, force: true });
		}
	}

	/**
	 * Once per window, after it starts: check, and install or say so as the mode asks. `say` gets at most
	 * one line, and only when there is something to do or that was done. Never throws.
	 */
	async onStart(say: (text: string, level: "info" | "warning") => void): Promise<void> {
		if (this.startupDone) return;
		this.startupDone = true;
		if (this.mode() === "off" || !this.managed) return;
		if ((this.options.env ?? process.env).PI_OFFLINE) return;
		try {
			const result = await this.check();
			const { latest } = result;
			if (!latest) return;
			if (isNewer(latest, result.installed)) {
				// Re-read: `/pager update off` or `notify` may have landed while npm was answering.
				const now = this.mode();
				if (now === "off") return;
				if (now === "notify") {
					// Pi says this itself at startup, with its own command.
					if (this.harness === "omp") say(`📟 Pied Pager ${latest} is out (you have ${result.installed}). /pager update installs it.`, "info");
					return;
				}
				// A failed install waits a few hours before windows try it again; /pager update tries at once.
				const failed = this.readCache()?.failed?.[this.root];
				if (failed?.version === latest && this.now() - failed.at < CHECK_EVERY_MS) return;
				const outcome = await this.install();
				if (outcome === "busy") return;
				if (outcome.ok && outcome.version && !isNewer(latest, outcome.version)) {
					say(`📟 Updated Pied Pager to ${outcome.version}. ${restartHint(this.harness)}`, "info");
				} else {
					const cache = this.readCache();
					const failed = { ...(typeof cache?.failed === "object" ? cache.failed : {}), [this.root]: { version: latest, at: this.now() } };
					this.writeCache({ checkedAt: this.now(), latest, ...cache, failed });
					say(`📟 Pied Pager ${latest} is out, but updating didn't work. /pager update tries again and shows why.`, "warning");
				}
				return;
			}
			// Another window already installed it; this one still runs the old code.
			if (isNewer(result.installed, this.running)) say(`📟 Pied Pager ${result.installed} is installed. ${restartHint(this.harness)}`, "info");
		} catch {}
	}
}
