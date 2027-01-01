import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { generateKeyPair, keyFingerprint, normalizeCode, pairingCode, Signer, uuidv7, verify } from "../../../core/crypto";
import { defaultSettings, HostState } from "../../../core/state";
import { tempHome } from "../../helpers";

describe("crypto", () => {
	test("signatures verify only for their message and key", async () => {
		const a = await generateKeyPair();
		const b = await generateKeyPair();
		const signer = await Signer.from(a);
		const signature = await signer.sign("hello");
		expect(await verify(a.publicKey, "hello", signature)).toBe(true);
		expect(await verify(a.publicKey, "hellO", signature)).toBe(false);
		expect(await verify(b.publicKey, "hello", signature)).toBe(false);
		expect(await verify("not base64!", "hello", signature)).toBe(false);
		expect(await verify(a.publicKey, "hello", "garbage")).toBe(false);
		expect(keyFingerprint(a.publicKey)).toMatch(/^[0-9a-f]{16}$/);
	});

	test("pairing codes normalize", () => {
		const code = pairingCode();
		expect(code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
		expect(normalizeCode(code.toLowerCase().replace("-", " "))).toBe(code);
	});

	test("uuidv7 sorts by time", () => {
		expect(uuidv7(1000) < uuidv7(2000)).toBe(true);
	});
});

describe("host state", () => {
	test("creates config, key and token once", async () => {
		const home = tempHome();
		const first = await HostState.open(home);
		const second = await HostState.open(home);
		expect(second.config).toEqual(first.config);
		expect(second.hostKey.publicKey).toBe(first.hostKey.publicKey);
		expect(second.agentToken).toBe(first.agentToken);
		expect(fs.statSync(path.join(home, "host-key.json")).mode & 0o777).toBe(0o600);
	});

	test("settings read fresh from the file, and reset to their defaults for every window", async () => {
		const home = tempHome();
		const here = await HostState.open(home);
		const there = await HostState.open(home);
		expect(here.settings()).toEqual(defaultSettings());
		there.updateConfig({ summaries: false, prompts: true, pushPreview: false });
		const file = path.join(home, "config.json");
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), port: 50123, hostName: "Studio", launchCommands: { pi: ["pi", "--thinking", "high"] }, updates: "sometimes" }));
		// A window sees what another changed and what was edited by hand; a value that makes no sense reads as the default.
		expect(here.settings()).toEqual({ ...defaultSettings(), summaries: false, prompts: true, pushPreview: false, port: 50123, hostName: "Studio", launchCommands: { pi: ["pi", "--thinking", "high"] } });
		expect(here.pushPreview()).toBe(false);

		here.resetSettings(["summaries", "port", "launchCommands"]);
		expect(there.settings()).toEqual({ ...defaultSettings(), prompts: true, pushPreview: false, hostName: "Studio" });
		expect(there.launchCommand("pi")).toBeUndefined();
		// The id, the paired devices and the keys are not settings.
		expect(JSON.parse(fs.readFileSync(file, "utf8")).hostId).toBe(here.config.hostId);
		// A running window keeps the port and name it opened with until it restarts.
		expect(here.config.port).toBe(defaultSettings().port);
		here.resetSettings(["hostName", "prompts"]);
		expect(here.config.hostName).toBe(defaultSettings().hostName);
		expect(here.config.prompts).toBe(false);
		expect((await HostState.open(home)).config).toEqual({ hostId: here.config.hostId, sudo: false, ...defaultSettings(), pushPreview: false });
	});
	test("resetting every setting leaves Remote Sudo as /pager sudo set it", async () => {
		const state = await HostState.open(tempHome());
		state.updateConfig({ sudo: true, prompts: true });
		state.resetSettings(Object.keys(state.settings()) as (keyof ReturnType<typeof defaultSettings>)[]);
		expect(state.settings()).toEqual(defaultSettings());
		expect(state.sudoOn()).toBe(true);
	});


	test("the hello is claimed once per computer", async () => {
		const home = tempHome();
		const windows = await Promise.all([HostState.open(home), HostState.open(home), HostState.open(home)]);
		expect(windows.map(state => state.claimWelcome()).filter(Boolean)).toHaveLength(1);
		expect((await HostState.open(home)).claimWelcome()).toBe(false);
	});

	test("only this user can read the home folder and the paired devices", async () => {
		const home = tempHome();
		fs.chmodSync(home, 0o755);
		const state = await HostState.open(home);
		state.addDevice({ deviceId: "phone-1234", name: "Phone", publicKey: "k", pairedAt: "now" });
		expect(fs.statSync(home).mode & 0o777).toBe(0o700);
		expect(fs.statSync(path.join(home, "devices.json")).mode & 0o777).toBe(0o600);
	});

	test("sessions starting at once on a fresh computer agree on one identity", async () => {
		const home = tempHome();
		const states = await Promise.all([HostState.open(home), HostState.open(home), HostState.open(home)]);
		const onDisk = await HostState.open(home);
		for (const state of states) {
			expect(state.config.hostId).toBe(onDisk.config.hostId);
			expect(state.hostKey.publicKey).toBe(onDisk.hostKey.publicKey);
			expect(state.agentToken).toBe(onDisk.agentToken);
		}
	});

	test("a pairing code works once", async () => {
		const state = await HostState.open(tempHome());
		const { code } = state.createPairingCode();
		expect(state.consumePairingCode(code.toLowerCase())).toBe(true);
		expect(state.consumePairingCode(code)).toBe(false);
	});

	test("wrong codes leave an open offer alone", async () => {
		const state = await HostState.open(tempHome());
		const { code } = state.createPairingCode();
		for (let attempt = 0; attempt < 50; attempt++) expect(state.consumePairingCode("AAAA-AAAA")).toBe(false);
		expect(state.consumePairingCode(code)).toBe(true);
	});

	test("codes expire", async () => {
		const state = await HostState.open(tempHome());
		const { code } = state.createPairingCode(Date.now() - 11 * 60 * 1000);
		expect(state.consumePairingCode(code)).toBe(false);
	});

	test("a lock left by a crashed process is broken", async () => {
		const home = tempHome();
		const state = await HostState.open(home);
		const lock = path.join(home, ".lock");
		fs.mkdirSync(lock);
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(lock, old, old);
		state.addDevice({ deviceId: "a", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		expect(state.devices()).toHaveLength(1);
		expect(fs.existsSync(lock)).toBe(false);
	});

	test("devices are shared between processes and revoke by name or id prefix", async () => {
		const home = tempHome();
		const a = await HostState.open(home);
		const b = await HostState.open(home);
		a.addDevice({ deviceId: "aaaa1111-x", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		a.addDevice({ deviceId: "bbbb2222-x", name: "Watch", publicKey: "k", pairedAt: new Date().toISOString() });
		expect(b.devices().map(device => device.name)).toEqual(["iPhone", "Watch"]);
		expect(b.revoke("IPHONE").map(device => device.deviceId)).toEqual(["aaaa1111-x"]);
		expect(b.revoke("bbbb").map(device => device.name)).toEqual(["Watch"]);
		expect(b.revoke("nothing")).toEqual([]);
		await Bun.sleep(5);
		expect(a.devices()).toEqual([]);
	});
});
