import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { PagerCommands, type PagerBridge, shellPath, sudoAnsweredMessage } from "../../../core/commands";
import { generateKeyPair } from "../../../core/crypto";
import { appendAudit } from "../../../core/prompts";
import { sudoKeySigningString } from "../../../core/protocol";
import { RequestBook } from "../../../core/requests";
import { findAncestor, followSteps, keyHex, readSudoMessage, runningSteps, sudoFingerprint, sudoSocketPath, sudoSystem } from "../../../core/sudo";
import { testState } from "../../helpers";

const SETUP = path.resolve(import.meta.dir, "../../../sudo/setup.sh");

afterEach(() => {
	for (const session of ["main", "sub", "s1"]) runningSteps.clear(session);
});

describe("the message", () => {
	const fixtures = JSON.parse(fs.readFileSync(path.resolve(import.meta.dir, "../../sudo/messages.json"), "utf8")) as { name: string; fields: { hostId: string; uid: number; expiresAt: number }; message: string }[];
	for (const { name, fields, message } of fixtures) {
		test(`reads the module's own: ${name}`, () => {
			const bytes = Buffer.from(message, "base64");
			expect(readSudoMessage(bytes)).toEqual({ hostId: fields.hostId, uid: fields.uid, expiresAt: fields.expiresAt });
			// Cut anywhere, it is refused.
			for (let length = 0; length < bytes.length; length += 1 + Math.floor(bytes.length / 300)) expect(readSudoMessage(bytes.subarray(0, length))).toBeUndefined();
		});
	}

	test("the key proof has a tag of its own", () => {
		expect(sudoKeySigningString("h", "d", "PUB")).toBe("PP1-sudo-key\nh\nd\nPUB");
	});
});

describe("whose sudo it is", () => {
	test("the nearest window above it, never itself, and a loop of parents ends", () => {
		const windows = new Map([[10, "outer"], [20, "inner"]]);
		const find = (parents: [number, number][], pid: number) => findAncestor(pid, new Map(parents), at => windows.get(at));
		expect(find([[30, 25], [25, 20], [20, 15], [15, 10], [10, 1]], 30)).toBe("inner");
		expect(find([[20, 15], [15, 10]], 20)).toBe("outer");
		expect(find([[10, 1]], 10)).toBeUndefined();
		expect(find([[30, 31], [31, 30]], 30)).toBeUndefined();
		expect(find([], 30)).toBeUndefined();
	});
});

describe("the agent's step", () => {
	const bash = (toolCallId: string, command: string) => ({ toolCallId, toolName: "bash", args: { command } });
	test("is named only when it's the one thing running", () => {
		expect(runningSteps.only()).toBeUndefined();
		runningSteps.start("main", bash("1", "sudo a"));
		expect(runningSteps.only()).toMatchObject({ command: "sudo a", subagent: false });
		runningSteps.start("main", bash("2", "sudo b"));
		expect(runningSteps.only()).toBeUndefined();
		runningSteps.end("main", "1");
		expect(runningSteps.only()?.command).toBe("sudo b");
		runningSteps.start("main", { toolCallId: "3", toolName: "python", args: {} });
		expect(runningSteps.only()).toBeUndefined();
		runningSteps.clear("main");
		runningSteps.start("main", { toolCallId: "4", toolName: "read", args: {} });
		expect(runningSteps.only()).toBeUndefined();
	});

	test("a subagent's step counts, and the call that waits for it doesn't", () => {
		type Handler = (event: unknown, ctx: unknown) => void;
		const agent = (id: string, kind?: string) => {
			const handlers = new Map<string, Handler>();
			followSteps({ on: (event: string, handler: Handler) => handlers.set(event, handler) });
			const ctx = { sessionManager: { getSessionId: () => id }, agent: { kind } };
			return (event: string, value: unknown = {}) => handlers.get(event)!(value, ctx);
		};
		const main = agent("main", "main");
		const sub = agent("sub", "sub");
		main("tool_execution_start", { toolCallId: "t", toolName: "task", args: {} });
		sub("tool_execution_start", bash("b", "sudo c"));
		expect(runningSteps.only()).toMatchObject({ command: "sudo c", subagent: true });
		sub("agent_end");
		expect(runningSteps.only()).toBeUndefined();
	});
});

describe("/pager sudo", () => {
	async function setup(options: { check?: string; keys?: string[]; module?: boolean; supported?: boolean; copy?: boolean } = {}) {
		const state = await testState({ hostName: "Sam's Mac" });
		const devices: { deviceId: string; publicKey: string }[] = [];
		for (const name of options.keys ?? []) {
			const { publicKey } = await generateKeyPair();
			const deviceId: string = `device-${devices.length + 1}`;
			state.addDevice({ deviceId, name, publicKey: "k", pairedAt: new Date().toISOString() });
			state.setSudoKey(deviceId, publicKey);
			devices.push({ deviceId, publicKey });
		}
		const bridge = { releaseBadges: async () => {} } as unknown as PagerBridge;
		const commands = new PagerCommands(state, new RequestBook({ hostId: "h", hostName: "m" }), bridge);
		const settingsFile = path.join(state.home, "sudo.conf");
		const copied: string[] = [];
		const said = { check: options.check ?? "off" };
		commands.sudoSystem = sudoSystem({
			supported: options.supported ?? true,
			settingsFile,
			uid: 501,
			setupScript: "/opt/pied pager/setup.sh",
			check: async () => said.check,
			hasModule: () => options.module ?? true,
			copy: async text => {
				copied.push(text);
				return options.copy ?? true;
			},
		});
		const install = (publicKey: string, socket = sudoSocketPath(state.home)) => {
			fs.writeFileSync(settingsFile, `pied-pager-sudo 1\nuser 501\nhost ${state.config.hostId}\nname m\nsocket ${socket}\nkey ${keyHex(publicKey)}\n`);
			said.check = `on ${sudoFingerprint(publicKey)}`;
		};
		const run = async (args: string) => {
			let shown = "";
			await commands.run(args, { ui: { notify: text => (shown = text), setPanel() {} } });
			return shown;
		};
		return { state, devices, install, run, copied, said };
	}

	test("status tells every state apart", async () => {
		const off = await setup();
		expect(await off.run("sudo")).toContain("Remote Sudo is off");
		expect(await off.run("sudo setup")).toContain("First, pair your iPhone");
		expect(await off.run("sudo status")).toContain("waiting for your iPhone");

		const { run, install, devices, state, said } = await setup({ keys: ["iPhone"] });
		await run("sudo setup");
		expect(await run("sudo status")).toContain("waiting for one command in Terminal");
		install(devices[0]!.publicKey);
		const on = await run("sudo status");
		expect(on).toContain("Remote Sudo is on. When an agent's sudo needs you, iPhone asks for Face ID.");
		expect(on).toContain(sudoFingerprint(devices[0]!.publicKey));
		state.updateConfig({ sudo: false });
		expect(await run("sudo status")).toContain("paused");
		expect(await run("sudo setup")).toContain("Remote Sudo is on for iPhone");
		expect(state.sudoOn()).toBe(true);

		install((await generateKeyPair()).publicKey);
		expect(await run("sudo status")).toContain("belongs to no iPhone paired now");
		install(devices[0]!.publicKey, "/elsewhere/sudo.sock");
		expect(await run("sudo status")).toContain("different Pied Pager folder");
		said.check = "repair The module isn't signed by Pied Pager.";
		expect(await run("sudo status")).toContain("needs repair: The module isn't signed by Pied Pager.");
	});

	/** What a shown command hands to bash as root: the words in the file it names. */
	const wordsOf = (command: string) => {
		const file = spawnSync("/bin/sh", ["-c", `sudo() { printf '%s' "$2"; }; ${command}`], { encoding: "utf8" }).stdout;
		const run = spawnSync("/bin/bash", ["-c", `exec() { printf '%s\\n' "$@"; }; . "$1"`, "sh", file], { encoding: "utf8" });
		return { file, words: run.stdout.trimEnd().split("\n") };
	};

	test("setup shows one command that a shell reads back word for word, and runs nothing", async () => {
		const { run, state, devices, copied } = await setup({ keys: ["iPhone"] });
		const shown = await run("sudo setup");
		expect(state.sudoOn()).toBe(true);
		expect(copied).toHaveLength(1);
		expect(shown.split("\n")).toContain(copied[0]!);
		expect(shown).toContain(sudoFingerprint(devices[0]!.publicKey));
		expect(shown).toContain("on your clipboard");
		const { file, words } = wordsOf(copied[0]!);
		expect(file).toBe(path.join(state.home, "sudo-setup"));
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(words).toEqual(["/bin/bash", "/opt/pied pager/setup.sh", "install", "--host-id", state.config.hostId, "--host-name", "Sam's Mac", "--socket", sudoSocketPath(state.home), "--key", keyHex(devices[0]!.publicKey)]);
		// Every option is one the script knows.
		const script = fs.readFileSync(SETUP, "utf8");
		for (const option of words.filter(word => word.startsWith("--"))) expect(script).toContain(`${option})`);
	});

	test("the command fits a narrow window, so copying it off the screen keeps it whole", () => {
		const home = "/Users/a-rather-long-name";
		const command = `sudo /bin/bash ${shellPath(`${home}/.omp/pied-pager/sudo-setup`, home)}`;
		expect(command).toBe("sudo /bin/bash ~/.omp/pied-pager/sudo-setup");
		expect(command.length).toBeLessThan(60);
		// A `~` inside quotes would not be the home folder, and another account's folder isn't ours.
		expect(shellPath(`${home}/my pager/sudo-setup`, home)).toBe(`'${home}/my pager/sudo-setup'`);
		expect(shellPath(`${home}-too/sudo-setup`, home)).toBe(`${home}-too/sudo-setup`);
	});

	test("setup asks which of two phones, and takes a name", async () => {
		const { run, copied, devices, state } = await setup({ keys: ["Work iPhone", "iPhone"], copy: false });
		expect(await run("sudo setup")).toContain("Pick one: /pager sudo setup Work iPhone");
		expect(copied).toEqual([]);
		expect(state.sudoOn()).toBe(false);
		expect(await run("sudo setup nope")).toContain('No device called "nope"');
		expect(await run("sudo setup iphone")).toContain("copy the command below");
		expect(wordsOf(copied[0]!).words).toContain(keyHex(devices[1]!.publicKey));
	});

	test("setup says what's in the way", async () => {
		const source = await setup({ keys: ["iPhone"], module: false });
		expect(await source.run("sudo setup")).toContain("only the npm package has");
		expect(source.state.sudoOn()).toBe(false);
		const linux = await setup({ keys: ["iPhone"], supported: false });
		for (const args of ["sudo", "sudo setup"]) expect(await linux.run(args)).toContain("needs a Mac with macOS 14 or later");
		expect(await linux.run("sudo frobnicate")).toContain("takes setup, off or status");
	});

	test("off stops asking at once and shows how to remove the rest", async () => {
		const { run, state, install, devices, copied } = await setup({ keys: ["iPhone"] });
		state.updateConfig({ sudo: true });
		install(devices[0]!.publicKey);
		const shown = await run("sudo off");
		expect(shown.split("\n")).toContain(copied[0]!);
		expect(wordsOf(copied[0]!)).toEqual({ file: path.join(state.home, "sudo-remove"), words: ["/bin/bash", "/opt/pied pager/setup.sh", "remove"] });
		expect(state.sudoOn()).toBe(false);
		const clean = await setup();
		expect(await clean.run("sudo off")).toContain("nothing of it is installed");
	});

	test("unpairing the phone sudo trusts says that it still does", async () => {
		const { run, install, devices } = await setup({ keys: ["iPhone", "Spare"] });
		install(devices[0]!.publicKey);
		expect(await run("revoke spare")).not.toContain("Sudo on this Mac");
		expect(await run("revoke iphone")).toContain("Sudo on this Mac still trusts its key");
	});

	test("the log lists how each one ended", async () => {
		const { run, state } = await setup();
		const entry = { at: new Date().toISOString(), kind: "sudo" as const, sessionId: "s", project: "app" };
		appendAudit(state.home, { ...entry, deviceId: "d", device: "iPhone", outcome: "approved" });
		appendAudit(state.home, { ...entry, deviceId: "", device: "", outcome: "expired" });
		const log = await run("log");
		expect(log).toContain("iPhone → app · sudo: approved");
		expect(log).toContain("No answer → app · sudo: nobody answered in time");
		expect(sudoAnsweredMessage(false, "iPhone")).toContain("denied on iPhone");
	});
});
