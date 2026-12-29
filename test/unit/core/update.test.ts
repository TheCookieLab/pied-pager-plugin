import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { PagerCommands } from "../../../core/commands";
import type { PagerBridge } from "../../../core/commands";
import { RequestBook } from "../../../core/requests";
import { isNewer, isPackageInstall, PACKAGE_ROOT, updateCommand, Updater, type UpdaterOptions, type UpdateMode } from "../../../core/update";
import { FAST_TIMING, tempHome, testState } from "../../helpers";

/** A fake install: `<tmp>/node_modules/pied-pager/package.json` at `version`. */
function fakeInstall(version: string, checkout = false): string {
	const root = checkout ? path.join(tempHome(), "plugin") : path.join(tempHome(), "node_modules", "pied-pager");
	fs.mkdirSync(root, { recursive: true });
	setVersion(root, version);
	return root;
}

function setVersion(root: string, version: string): void {
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "pied-pager", version }));
}

function updater({ latest, mode, ...options }: Partial<Omit<UpdaterOptions, "mode">> & { latest?: string; mode?: UpdateMode | (() => UpdateMode); root: string }) {
	const calls = { fetch: 0, run: [] as string[][] };
	let now = 1_000_000;
	const instance = new Updater({
		harness: "omp",
		home: tempHome(),
		mode: typeof mode === "function" ? mode : () => mode ?? "auto",
		fetchLatest: async () => {
			calls.fetch++;
			if (!latest) throw new Error("offline");
			return latest;
		},
		run: async command => {
			calls.run.push(command);
			return { code: 0, output: "" };
		},
		now: () => now,
		env: {},
		...options,
	});
	return { updater: instance, calls, advance: (ms: number) => (now += ms) };
}

function collect() {
	const said: { text: string; level: string }[] = [];
	return { said, say: (text: string, level: string) => said.push({ text, level }) };
}

describe("versions", () => {
	test("newer compares numbers, not strings, and skips pre-releases", () => {
		expect(isNewer("0.10.0", "0.9.9")).toBe(true);
		expect(isNewer("1.0.0", "0.99.0")).toBe(true);
		expect(isNewer("0.5.0", "0.5.0")).toBe(false);
		expect(isNewer("0.4.9", "0.5.0")).toBe(false);
		expect(isNewer("0.0.0-stage", "0.0.0")).toBe(false);
		expect(isNewer("0.5.0", "0.5.0-rc.1")).toBe(true);
		expect(isNewer("garbage", "0.5.0")).toBe(false);
	});

	test("a checkout is not a package install; node_modules is", () => {
		expect(isPackageInstall("/Users/me/Workspace/pied-pager/plugin")).toBe(false);
		expect(isPackageInstall("/Users/me/.omp/plugins/node_modules/pied-pager")).toBe(true);
		expect(isPackageInstall("C:\\Users\\me\\.pi\\agent\\npm\\node_modules\\pied-pager")).toBe(true);
		// These tests run from a checkout.
		expect(isPackageInstall(PACKAGE_ROOT)).toBe(false);
	});
});

describe("the update command", () => {
	test("a compiled harness runs itself", () => {
		expect(updateCommand("omp", ["bun", "/$bunfs/root/omp"], "/usr/local/bin/omp")).toEqual(["/usr/local/bin/omp", "plugin", "upgrade", "pied-pager"]);
	});

	test("a script harness runs its runtime with the script", () => {
		const script = path.join(tempHome(), "cli.js");
		fs.writeFileSync(script, "");
		expect(updateCommand("pi", ["node", script], "/opt/homebrew/bin/node")).toEqual(["/opt/homebrew/bin/node", script, "update", "npm:pied-pager"]);
	});

	test("otherwise it looks on PATH", () => {
		expect(updateCommand("pi", ["x", "/nowhere/cli.js"], "/usr/bin/node")).toEqual(["pi", "update", "npm:pied-pager"]);
	});
});

describe("on start", () => {
	test("auto installs a new version and says to restart", async () => {
		const root = fakeInstall("0.5.0");
		const { updater: u, calls } = updater({
			root,
			latest: "0.6.0",
			run: async command => {
				calls.run.push(command);
				setVersion(root, "0.6.0");
				return { code: 0, output: "" };
			},
		});
		const { said, say } = collect();
		await u.onStart(say);
		expect(calls.run).toHaveLength(1);
		expect(said).toEqual([{ text: "📟 Updated Pied Pager to 0.6.0. Restart your Oh My Pi windows to load it.", level: "info" }]);
		// Once per window.
		await u.onStart(say);
		expect(said).toHaveLength(1);
	});

	test("one npm answer serves every window for a few hours", async () => {
		const root = fakeInstall("0.5.0");
		const home = tempHome();
		const first = updater({ root, home, latest: "0.5.0" });
		await first.updater.onStart(() => {});
		const second = updater({ root, home, latest: "0.5.0" });
		await second.updater.onStart(() => {});
		expect(first.calls.fetch + second.calls.fetch).toBe(1);
		expect(await second.updater.check(true)).toEqual({ running: "0.5.0", installed: "0.5.0", latest: "0.5.0" });
		expect(second.calls.fetch).toBe(1);
	});

	test("up to date, offline, off or a checkout: nothing to say", async () => {
		for (const options of [
			{ root: fakeInstall("0.5.0"), latest: "0.5.0" },
			{ root: fakeInstall("0.5.0") },
			{ root: fakeInstall("0.5.0"), latest: "0.6.0", mode: "off" as const },
			{ root: fakeInstall("0.5.0", true), latest: "0.6.0" },
		]) {
			const { updater: u, calls } = updater(options);
			const { said, say } = collect();
			await u.onStart(say);
			expect(said).toEqual([]);
			expect(calls.run).toEqual([]);
		}
	});

	test("notify says so in Oh My Pi and leaves Pi's own notice alone", async () => {
		const omp = updater({ root: fakeInstall("0.5.0"), latest: "0.6.0", mode: "notify" });
		const { said, say } = collect();
		await omp.updater.onStart(say);
		expect(said.map(s => s.text)).toEqual(["📟 Pied Pager 0.6.0 is out (you have 0.5.0). /pager update installs it."]);
		expect(omp.calls.run).toEqual([]);

		const pi = updater({ root: fakeInstall("0.5.0"), latest: "0.6.0", mode: "notify", harness: "pi" });
		const quiet = collect();
		await pi.updater.onStart(quiet.say);
		expect(quiet.said).toEqual([]);
	});

	test("a mode changed while npm answers wins", async () => {
		let mode: UpdateMode = "auto";
		const { updater: u, calls } = updater({
			root: fakeInstall("0.5.0"),
			mode: () => mode,
			fetchLatest: async () => {
				mode = "off";
				return "0.6.0";
			},
		});
		const { said, say } = collect();
		await u.onStart(say);
		expect(calls.run).toEqual([]);
		expect(said).toEqual([]);
	});

	test("a version another window installed asks for a restart", async () => {
		const root = fakeInstall("0.5.0");
		const { updater: u, calls } = updater({ root, latest: "0.6.0", harness: "pi" });
		setVersion(root, "0.6.0");
		const { said, say } = collect();
		await u.onStart(say);
		expect(calls.run).toEqual([]);
		expect(said.map(s => s.text)).toEqual(["📟 Pied Pager 0.6.0 is installed. Run /reload (or restart Pi) to load it."]);
	});

	test("a failed install warns once, then waits before trying again", async () => {
		const root = fakeInstall("0.5.0");
		const home = tempHome();
		const failing = async () => ({ code: 1, output: "EACCES" });
		const first = updater({ root, home, latest: "0.6.0", run: failing });
		const { said, say } = collect();
		await first.updater.onStart(say);
		expect(said.map(s => s.level)).toEqual(["warning"]);
		const second = updater({ root, home, latest: "0.6.0" });
		await second.updater.onStart(say);
		expect(second.calls.run).toEqual([]);
		expect(said).toHaveLength(1);
		// The other harness's copy has its own installer, so it still tries.
		const other = updater({ root: fakeInstall("0.5.0"), home, latest: "0.6.0", harness: "pi" });
		await other.updater.onStart(say);
		expect(other.calls.run).toHaveLength(1);
	});

	test("only one window installs at a time", async () => {
		const root = fakeInstall("0.5.0");
		const home = tempHome();
		fs.mkdirSync(path.join(home, "update.lock"));
		const { updater: u, calls } = updater({ root, home, latest: "0.6.0" });
		expect(await u.install()).toBe("busy");
		expect(calls.run).toEqual([]);
	});
});

describe("/pager update", () => {
	const bridge = {
		start: async () => {},
		urls: () => [],
		status: () => ({ role: "leader", urls: [] }),
		keyFingerprint: "ab12",
		keyHash: "ab",
		pushError: undefined,
		testPush: async () => [],
		releaseBadges: async () => {},
	} as unknown as PagerBridge;

	async function setup(u: Updater, state?: Awaited<ReturnType<typeof testState>>) {
		state ??= await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const commands = new PagerCommands(state, book, bridge, FAST_TIMING, u);
		const notes: { text: string; level: string }[] = [];
		const ui = { notify: (text: string, level: string) => notes.push({ text, level }), setPanel: () => {} };
		return { state, run: (args: string) => commands.run(args, { ui }), notes, dispose: () => commands.dispose() };
	}

	test("help heads its list with the running version", async () => {
		const { updater: u } = updater({ root: fakeInstall("0.5.0"), latest: "0.5.0" });
		const { run, notes, dispose } = await setup(u);
		await run("help");
		expect(notes.pop()!.text).toStartWith("📟 Pied Pager 0.5.0: answer");
		dispose();
	});

	test("installs now and celebrates", async () => {
		const root = fakeInstall("0.5.0");
		const { updater: u } = updater({
			root,
			latest: "0.6.0",
			run: async () => {
				setVersion(root, "0.6.0");
				return { code: 0, output: "" };
			},
		});
		const { run, notes, dispose } = await setup(u);
		await run("update");
		expect(notes.map(n => n.text)).toEqual([
			"⏳ Installing Pied Pager 0.6.0 (you have 0.5.0)…",
			"🎉 Updated Pied Pager to 0.6.0. Restart your Oh My Pi windows to load it.",
		]);
		dispose();
	});

	test("shows the installer's words when it fails", async () => {
		const { updater: u } = updater({ root: fakeInstall("0.5.0"), latest: "0.6.0", run: async () => ({ code: 1, output: "npm ERR! 403" }) });
		const { run, notes, dispose } = await setup(u);
		await run("update");
		expect(notes.at(-1)!.level).toBe("error");
		expect(notes.at(-1)!.text).toContain("npm ERR! 403");
		expect(notes.at(-1)!.text).toContain("omp plugin upgrade pied-pager");
		dispose();
	});

	test("up to date, and a checkout points at git", async () => {
		const current = await setup(updater({ root: fakeInstall("0.5.0"), latest: "0.5.0" }).updater);
		await current.run("update");
		expect(current.notes.map(n => n.text)).toEqual(["✨ You're up to date: Pied Pager 0.5.0 is the latest."]);
		current.dispose();

		const checkout = await setup(updater({ root: fakeInstall("0.5.0", true), latest: "0.6.0" }).updater);
		await checkout.run("update");
		expect(checkout.notes[0]!.text).toContain("git pull");
		checkout.dispose();
	});

	test("sets the mode for every window, and status shows it", async () => {
		const shared = await testState();
		const { state, run, notes, dispose } = await setup(updater({ root: fakeInstall("0.5.0"), latest: "0.5.0", mode: () => shared.updatesMode() }).updater, shared);
		expect(state.updatesMode()).toBe("auto");
		await run("update notify");
		expect(state.updatesMode()).toBe("notify");
		await run("update sometimes");
		expect(notes.at(-1)!.level).toBe("warning");
		expect(state.updatesMode()).toBe("notify");
		await run("status");
		// The version is one fact and how it updates is a setting, listed with its default.
		expect(notes.at(-1)!.text).toMatch(/Version\s+0\.5\.0\n/);
		expect(notes.at(-1)!.text).toMatch(/\/pager update +notify +auto +says when a new version is out/);
		dispose();
	});
});
