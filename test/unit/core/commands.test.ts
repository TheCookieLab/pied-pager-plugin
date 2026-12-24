import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { answeredOnMessage, approvalAnsweredMessage, PAGER_USAGE, PagerCommands, pagerCompletions, pairedMessage, pairingUrl, sinceDay } from "../../../core/commands";
import type { PagerBridge, PagerWindow } from "../../../core/commands";
import { Follower } from "../../../core/follow";
import { appendAudit } from "../../../core/prompts";
import type { WireFollow } from "../../../core/protocol";
import { RequestBook } from "../../../core/requests";
import type { HostState } from "../../../core/state";
import { ompPagerUI } from "../../../omp/ui";
import { FAST_TIMING, tempHome, testState, waitFor } from "../../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fakeUi(idle = true) {
	const notes: { text: string; level: string }[] = [];
	const inputs = new Set<(data: string) => { consume?: boolean } | undefined>();
	/** Type `data` into the terminal; true when a listener consumed it. */
	const press = (data: string) => [...inputs].some(handler => handler(data)?.consume === true);
	const widgets = new Map<string, readonly string[]>();
	type Factory = () => { render(width: number): readonly string[] };
	const ctx = {
		ui: {
			notify: (text: string, level = "info") => notes.push({ text, level }),
			setWidget: (key: string, content: Factory | undefined) => {
				if (!content) return widgets.delete(key);
				// A plain line array would be cut at ten lines by OMP.
				expect(typeof content).toBe("function");
				widgets.set(key, content().render(200));
			},
			onTerminalInput: (handler: (data: string) => { consume?: boolean } | undefined) => {
				inputs.add(handler);
				return () => inputs.delete(handler);
			},
		},
		isIdle: () => idle,
		mode: "tui",
	};
	/** What /pager status or help shows right now, without its closing hint. */
	const sheet = () => widgets.get("pied-pager-sheet")?.slice(0, -2).join("\n");
	return { ctx: { ui: ompPagerUI(ctx as never) }, notes, widgets, press, inputs, sheet };
}

/** A bridge that leads on loopback without serving anything: `/pager` only reads what it reports. */
function fakeBridge(released: string[][] = []): PagerBridge {
	return {
		start: async () => {},
		urls: () => ["https://127.0.0.1:47474"],
		status: () => ({ role: "leader", urls: ["https://127.0.0.1:47474"] }),
		listen: async () => {},
		keyFingerprint: "ab12 cd34",
		keyHash: "ab".repeat(32),
		pushError: undefined,
		testPush: async () => [],
		releaseBadges: async devices => {
			released.push(devices.map(device => device.name));
		},
	};
}

async function setup() {
	const state = await testState();
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	const released: string[][] = [];
	const commands = new PagerCommands(state, book, fakeBridge(released), FAST_TIMING);
	cleanup.push(() => commands.dispose());
	return { state, commands, released };
}

/** What the hub does when a device redeems a pairing code. */
function redeem(state: HostState, code: string, deviceId: string, name: string) {
	expect(state.consumePairingCode(code)).toBe(true);
	state.addDevice({ deviceId, name, publicKey: "k", pairedAt: new Date().toISOString() });
}

describe("/pager", () => {
	test("the pairing URL carries every address", () => {
		const url = new URL(
			pairingUrl({ hostId: "h", hostName: "Mac & Co", urls: ["http://a:1", "http://b:1"], code: "ABCD-EFGH", keyFingerprint: "f",
	keyHash: "f", expiresAt: "e" }),
		);
		expect(url.protocol).toBe("piedpager:");
		expect(url.searchParams.getAll("url")).toEqual(["http://a:1", "http://b:1"]);
		expect(url.searchParams.get("hostName")).toBe("Mac & Co");
	});

	test("pair shows a code, then celebrates the new device", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("pair", ui.ctx);
		const lines = ui.widgets.get("pied-pager-pair")!;
		expect(lines[0]).toContain("📟 Pair your iPhone with");
		expect(lines[0]).toContain("Pair a computer");
		// A blank row on each side of the QR code block keeps it apart from the text and the editor.
		expect(lines[1]).toBe("");
		expect(lines.at(-1)).toBe("");
		expect(lines.at(-2)).toContain("Host key");
		expect(lines.find(line => line.startsWith("Waiting for your phone"))).toContain("Apple Watch");
		const codeLine = lines.find(line => line.startsWith("Or enter code"))!;
		const code = codeLine.split(" ")[3]!;

		redeem(state, code, "watch-0001", "David's Watch");
		await waitFor(() => ui.notes.find(note => note.text.includes("Pied Pager is paired with David's Watch")));
		expect(ui.widgets.size).toBe(0);

		// Pairing again keeps the device id; it is still celebrated.
		ui.notes.length = 0;
		await commands.run("pair", ui.ctx);
		const again = ui.widgets.get("pied-pager-pair")!.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		await Bun.sleep(5);
		redeem(state, again, "watch-0001", "David's Watch");
		await waitFor(() => ui.notes.find(note => note.text.includes("Pied Pager is paired with David's Watch")));
	});

	test("pair cancel puts the QR code away, and its code stops working", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("pair cancel", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("No pairing code is open");

		await commands.run("pair", ui.ctx);
		const lines = ui.widgets.get("pied-pager-pair")!;
		expect(lines.find(line => line.startsWith("Not now?"))).toBe("Not now? Press Esc or run /pager pair cancel to put this away.");
		const code = lines.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		await commands.run("pair cancel", ui.ctx);
		expect(ui.widgets.size).toBe(0);
		expect(ui.inputs.size).toBe(0);
		expect(ui.notes.pop()!.text).toContain("👋 Pairing put away, and that code no longer works.");
		expect(state.consumePairingCode(code)).toBe(false);
	});

	test("Esc puts the QR code away, and still reaches a working agent", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("pair", ui.ctx);
		const first = ui.widgets.get("pied-pager-pair")!.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		expect(ui.press("a")).toBe(false);
		// Esc's key release (kitty protocol) is not a press.
		expect(ui.press("\x1b[27;1:3u")).toBe(false);
		expect(ui.widgets.size).toBe(1);
		expect(ui.press("\x1b")).toBe(true);
		expect(ui.widgets.size).toBe(0);
		expect(ui.notes.pop()!.text).toContain("👋 Pairing put away");
		expect(state.consumePairingCode(first)).toBe(false);
		// Once it's away, Esc is the editor's again.
		expect(ui.press("\x1b")).toBe(false);

		const busy = fakeUi(false);
		await commands.run("pair", busy.ctx);
		expect(busy.press("\x1b[27u")).toBe(false);
		expect(busy.widgets.size).toBe(0);
	});

	test("a new pair replaces the last code", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("pair", ui.ctx);
		const first = ui.widgets.get("pied-pager-pair")!.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		await commands.run("pair", ui.ctx);
		expect(ui.inputs.size).toBe(1);
		expect(state.consumePairingCode(first)).toBe(false);
	});

	test("allow, disallow, prompts and log", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("allow", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Nothing is paired yet");
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await commands.run("prompts", ui.ctx);
		expect(ui.notes.pop()!.text).toMatch(/Prompts: off\.[\s\S]*iPhone +answers only/);
		await commands.run("allow ipad", ui.ctx);
		expect(ui.notes.pop()!.text).toContain('No paired device goes by "ipad"');

		// The first allow turns prompts on, and says plainly what that means.
		await commands.run("allow iphone", ui.ctx);
		const allowed = ui.notes.pop()!.text;
		expect(allowed).toContain("🎙️ iPhone can now send prompts to your sessions here (prompts are on for this computer now).");
		expect(allowed).toContain("including running commands");
		expect(allowed).toContain("The first prompt from iPhone asks for Face ID and hands this computer its prompt key.");
		expect(state.promptsOn()).toBe(true);
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("🎙️ can prompt");
		await commands.run("status", ui.ctx);
		expect(ui.sheet()).toMatch(/Prompts +on for iPhone/);

		await commands.run("prompts off", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("🔇 Prompts are off.");
		expect(state.promptsOn()).toBe(false);
		await commands.run("prompts", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Prompts: off (iPhone allowed once they're back on).");
		await commands.run("prompts on", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("iPhone can send them.");
		await commands.run("prompts maybe", ui.ctx);
		expect(ui.notes.pop()!.level).toBe("warning");

		// A name two devices share allows neither; the label (name and id start) picks one.
		state.addDevice({ deviceId: "fedcba654321", name: "iPhone", publicKey: "k2", pairedAt: new Date().toISOString() });
		state.allowPrompts("abcdef123456", false);
		await commands.run("allow iPhone", ui.ctx);
		const ambiguous = ui.notes.pop()!;
		expect(ambiguous.level).toBe("warning");
		expect(ambiguous.text).toContain('2 paired devices go by "iPhone": iPhone (abcdef12) and iPhone (fedcba65).');
		expect(ambiguous.text).toContain("/pager allow iPhone (abcdef12)");
		expect(ambiguous.text).toContain("Nothing changed yet.");
		expect(state.device("abcdef123456")?.prompts?.allowed).toBeUndefined();
		await commands.run("allow iphone (abcdef12)", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("🎙️ iPhone (abcdef12) can now send prompts");
		expect(state.device("abcdef123456")?.prompts?.allowed).toBe(true);
		expect(state.device("fedcba654321")?.prompts?.allowed).toBeUndefined();
		await commands.run("status", ui.ctx);
		expect(ui.sheet()).toMatch(/Prompts +on for iPhone \(abcdef12\)/);

		await commands.run("disallow iPhone", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("🔇 iPhone (abcdef12) and iPhone (fedcba65) can't send prompts anymore.");
		expect(state.device("abcdef123456")?.prompts?.allowed).toBeUndefined();

		await commands.run("log", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Nothing from your devices yet.");
		const { appendAudit } = await import("../../../core/prompts");
		appendAudit(state.home, { at: new Date().toISOString(), kind: "prompt", deviceId: "abcdef123456", device: "iPhone", sessionId: "s", project: "relay", deliverAs: "followUp", outcome: "started", text: "Run the\ntests" });
		appendAudit(state.home, { at: new Date().toISOString(), kind: "prompt", deviceId: "abcdef123456", device: "iPhone", sessionId: "s", outcome: "device_not_allowed", chars: 4 });
		await commands.run("log", ui.ctx);
		const log = ui.notes.pop()!.text;
		expect(log).toMatch(/iPhone · refused: not allowed\n.*iPhone → relay · sent: Run the tests/);
		// An approval answered from a device is listed by tool and choice.
		appendAudit(state.home, { at: new Date().toISOString(), kind: "approval", deviceId: "abcdef123456", device: "iPhone", sessionId: "s", project: "relay", tool: "bash", choice: "Approve bash for this session", outcome: "approved" });
		await commands.run("log", ui.ctx);
		expect(ui.notes.pop()!.text).toMatch(/Latest from your devices, newest first\n\n.*iPhone → relay · bash: Approve bash for this session\n/);
		expect(approvalAnsweredMessage({ label: "Approve", role: "approve" }, "Watch")).toBe("📟 Approve on Watch. Off it goes!");
		expect(approvalAnsweredMessage({ label: "Deny", role: "deny" }, "iPhone")).toBe("📟 Deny on iPhone. That one stays put.");
	});

	test("devices, revoke and status", async () => {
		const { state, commands, released } = await setup();
		const ui = fakeUi();
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Nothing paired yet");
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await commands.run("devices", ui.ctx);
		const listed = ui.notes.pop()!.text;
		expect(listed).toContain("📱 1 paired device\n");
		expect(listed).toMatch(/ {2}iPhone {3}abcdef12 · paired today/);
		await commands.run("revoke", ui.ctx);
		const which = ui.notes.pop()!;
		expect(which.level).toBe("warning");
		expect(which.text).toContain("Paired now: iPhone.");
		await commands.run("revoke ipad", ui.ctx);
		expect(ui.notes.pop()!.text).toContain('No paired device goes by "ipad"');
		await commands.run("revoke iphone", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("👋 Unpaired iPhone. It can no longer");
		// Its badge stops counting this computer's questions.
		expect(released).toEqual([["iPhone"]]);
		await commands.run("", ui.ctx);
		const status = ui.sheet()!;
		expect(status).toMatch(/Reachable at +https:\/\/127\.0\.0\.1:/);
		expect(status).toMatch(/Paired +nothing yet/);
		expect(status).toContain("Next: /pager pair");
		await commands.run("bogus", ui.ctx);
		const unknown = ui.sheet()!;
		expect(unknown).toContain(`/pager doesn't know "bogus"`);
		expect(unknown).toContain("/pager pair");
		await commands.run("help", ui.ctx);
		expect(ui.sheet()).toStartWith("📟 Pied Pager:");
	});

	test("status and help sit above the editor until Esc, /pager close or the next /pager", async () => {
		const { commands } = await setup();
		const ui = fakeUi();
		const notes = ui.notes.length;
		await commands.run("status", ui.ctx);
		expect(ui.notes.length).toBe(notes);
		expect(ui.widgets.get("pied-pager-sheet")!.at(-1)).toBe("Press Esc or run /pager close to put this away.");
		expect(ui.press("a")).toBe(false);
		expect(ui.press("\x1b")).toBe(true);
		expect(ui.widgets.has("pied-pager-sheet")).toBe(false);
		expect(ui.inputs.size).toBe(0);
		// Once it's away, Esc is the editor's again.
		expect(ui.press("\x1b")).toBe(false);

		// A second sheet replaces the first, with one Esc listener between them.
		await commands.run("status", ui.ctx);
		await commands.run("help", ui.ctx);
		expect(ui.sheet()).toStartWith("📟 Pied Pager:");
		expect(ui.inputs.size).toBe(1);
		await commands.run("close", ui.ctx);
		expect(ui.widgets.has("pied-pager-sheet")).toBe(false);
		expect(ui.inputs.size).toBe(0);
		await commands.run("close", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("nothing to put away");

		// Any other /pager puts it away too; close also puts away a pairing code.
		await commands.run("help", ui.ctx);
		await commands.run("devices", ui.ctx);
		expect(ui.widgets.has("pied-pager-sheet")).toBe(false);
		await commands.run("pair", ui.ctx);
		await commands.run("close", ui.ctx);
		expect(ui.widgets.size).toBe(0);
		expect(ui.notes.pop()!.text).toContain("👋 Pairing put away");

		// While the agent works, Esc puts it away and still stops the agent.
		const busy = fakeUi(false);
		await commands.run("help", busy.ctx);
		expect(busy.press("\x1b")).toBe(false);
		expect(busy.widgets.size).toBe(0);
	});

	test("outside the terminal, OMP gets panels as lines and no Esc", () => {
		const set: unknown[] = [];
		const ui = ompPagerUI({ mode: "rpc", ui: { setWidget: (_key: string, content: unknown) => set.push(content) } } as never);
		expect(ui.onEscape).toBeUndefined();
		ui.setPanel("k", ["a", "b"]);
		expect(set).toEqual([["a", "b"]]);
	});

	test("without keys, status and help are plain notices", async () => {
		const { commands } = await setup();
		const notes: string[] = [];
		const ui = { notify: (text: string) => notes.push(text), setPanel: () => expect.unreachable() };
		await commands.run("help", { ui });
		expect(notes.pop()).toStartWith("📟 Pied Pager:");
		await commands.run("status", { ui });
		expect(notes.pop()).toContain("Reachable at");
	});

	test("celebrates every new device by name, with the app's name", () => {
		for (const pick of [0, 0.5, 0.99]) {
			const text = pairedMessage(["iPhone 17 Pro Max", "Apple Watch Ultra 4 (49mm)"], pick);
			expect(text).toContain("Pied Pager is paired with iPhone 17 Pro Max and Apple Watch Ultra 4 (49mm).");
		}
		expect(new Set([0, 0.5, 0.99].map(pick => pairedMessage(["iPhone"], pick))).size).toBe(3);
	});

	test("completes subcommands, then paired devices after revoke", () => {
		const devices = [
			{ deviceId: "d-1", name: "David's iPhone", publicKey: "", pairedAt: "2026-12-07T18:00:00Z" },
			{ deviceId: "d-2", name: "Watch", publicKey: "", pairedAt: "2026-12-07T18:05:00Z" },
		];
		expect(pagerCompletions("", devices)!.map(item => item.value)).toEqual(["pair", "devices", "revoke ", "status", "listen ", "push ", "summaries ", "allow ", "disallow ", "prompts ", "follow ", "log", "update ", "help"]);
		expect(pagerCompletions("allow ", devices)!.map(item => item.value)).toEqual(["allow David's iPhone", "allow Watch"]);
		expect(pagerCompletions("disallow da", devices)!.map(item => item.value)).toEqual(["disallow David's iPhone"]);
		expect(pagerCompletions("prompts o", devices)!.map(item => item.value)).toEqual(["prompts on", "prompts off"]);
		expect(pagerCompletions("update ", devices)!.map(item => item.value)).toEqual(["update auto", "update notify", "update off"]);
		expect(pagerCompletions("summaries o", devices)!.map(item => item.value)).toEqual(["summaries on", "summaries off"]);
		expect(pagerCompletions("summaries of", devices)!.map(item => item.value)).toEqual(["summaries off"]);
		expect(pagerCompletions("push ", devices)!.map(item => item.value)).toEqual(["push setup ", "push test"]);
		expect(pagerCompletions("push t", devices)!.map(item => item.value)).toEqual(["push test"]);
		expect(pagerCompletions("pair c", devices)!.map(item => item.value)).toEqual(["pair cancel"]);
		expect(pagerCompletions("re", devices)!.map(item => item.label)).toEqual(["revoke <name>"]);
		expect(pagerCompletions("x", devices)).toBeNull();
		expect(pagerCompletions("revoke ", devices)!.map(item => item.value)).toEqual(["revoke David's iPhone", "revoke Watch"]);
		expect(pagerCompletions("unpair wa", devices)!.map(item => item.value)).toEqual(["unpair Watch"]);
		expect(pagerCompletions("revoke ", [])).toBeNull();
		expect(pagerCompletions("pair now", devices)).toBeNull();
		const addresses = ["192.168.1.5", "100.70.0.1"];
		expect(pagerCompletions("listen ", devices, addresses)!.map(item => item.value)).toEqual([
			"listen auto",
			"listen tailscale",
			"listen lan",
			"listen loopback",
			"listen 192.168.1.5",
			"listen 100.70.0.1",
		]);
		expect(pagerCompletions("listen l", devices, addresses)!.map(item => item.value)).toEqual(["listen lan", "listen loopback"]);
		expect(pagerCompletions("listen 100", devices, addresses)!.map(item => item.description)).toEqual(["This Tailscale address only"]);
	});

	test("listen shows the choices, saves a new one, and refuses what this computer can't do", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		// A bridge that follows the setting the way the serving window does.
		let urls = ["https://127.0.0.1:47474"];
		const set: string[] = [];
		const bridge: PagerBridge = {
			...fakeBridge(),
			urls: () => urls,
			status: () => ({ role: "leader", urls }),
			listen: async setting => {
				state.updateConfig({ listen: setting });
				set.push(setting);
				urls = setting === "lan" ? ["https://100.70.0.1:47474", "https://192.168.1.5:47474"] : ["https://192.168.1.5:47474"];
			},
		};
		const commands = new PagerCommands(state, book, bridge, FAST_TIMING);
		commands.addresses = () => ["192.168.1.5", "100.70.0.1"];
		cleanup.push(() => commands.dispose());
		const ui = fakeUi();

		await commands.run("listen", ui.ctx);
		const shown = ui.notes.pop()!.text;
		expect(shown).toStartWith("📡 Listening: loopback · reachable at https://127.0.0.1:47474");
		expect(shown).toMatch(/ {2}loopback ✓ +This computer only/);
		expect(shown).toMatch(/ {2}lan +Every network here/);
		expect(shown).toMatch(/ {2}100\.70\.0\.1 +This Tailscale address only/);
		expect(shown).toContain("no restart needed");

		await commands.run("listen LAN", ui.ctx);
		const changed = ui.notes.pop()!;
		expect(changed.level).toBe("info");
		expect(changed.text).toStartWith("📡 Now listening on lan: every network here");
		expect(changed.text).toContain("at https://100.70.0.1:47474, https://192.168.1.5:47474.");
		expect(set).toEqual(["lan"]);
		expect(state.listenSetting()).toBe("lan");

		await commands.run("listen lan", ui.ctx);
		expect(ui.notes.pop()!.text).toStartWith("📡 Already listening on lan");
		expect(set).toEqual(["lan"]);

		// Moving away from an address a paired device knows says how to recover.
		state.addDevice({ deviceId: "d-1", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await commands.run("listen 192.168.1.5", ui.ctx);
		const narrowed = ui.notes.pop()!.text;
		expect(narrowed).toStartWith("📡 Now listening on 192.168.1.5: this address only.");
		expect(narrowed).toContain("Devices paired at https://100.70.0.1:47474 can't use it now. If one can't connect, run /pager pair");

		await commands.run("listen 10.9.9.9", ui.ctx);
		const stranger = ui.notes.pop()!;
		expect(stranger.level).toBe("warning");
		expect(stranger.text).toContain("This computer has no address 10.9.9.9. Its addresses: 192.168.1.5 and 100.70.0.1. Nothing changed.");
		await commands.run("listen wifi", ui.ctx);
		expect(ui.notes.pop()!.text).toContain('/pager listen takes auto, tailscale, lan, loopback, or one of this computer\'s addresses, not "wifi"');
		expect(set).toEqual(["lan", "192.168.1.5"]);
		expect(state.listenSetting()).toBe("192.168.1.5");

		// The same setting again retries a device port that couldn't open.
		urls = [];
		await commands.run("listen 192.168.1.5", ui.ctx);
		expect(set).toEqual(["lan", "192.168.1.5", "192.168.1.5"]);
	});
});

describe("/pager follow", () => {
	async function followSetup(options: { problem?: PagerWindow["followProblem"]; plus?: boolean; answer?: boolean; git?: boolean; running?: boolean } = {}) {
		const state = await testState();
		const plusUntil = new Date(Date.now() + 60_000).toISOString();
		state.addDevice({ deviceId: "3f2a91c0-1111-4111-8111-111111111111", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString(), ...((options.plus ?? true) ? { plusUntil } : {}) });
		const cwd = fs.realpathSync(tempHome());
		if (options.git ?? true) execFileSync("git", ["init", "-q"], { cwd });
		let wire: WireFollow | undefined;
		const session = { follow: () => wire, setFollow: (follow: WireFollow | undefined) => ((wire = follow), true) };
		const follower = new Follower({ session, plus: () => state.plusLive() });
		const commands = new PagerCommands(state, new RequestBook({ hostId: "h", hostName: "Test Mac" }), fakeBridge(), FAST_TIMING, undefined, follower);
		const notes: string[] = [];
		const asked: string[] = [];
		const ui = { notify: (text: string) => void notes.push(text), setPanel: () => {}, confirm: async (title: string, message: string) => (asked.push(`${title}\n${message}`), options.answer ?? true) };
		let offered = 0;
		const window: PagerWindow = { cwd, running: () => options.running ?? false, followProblem: options.problem, offerFollowTool: () => void offered++ };
		return { offered: () => offered, cwd, follower, notes, asked, run: (args: string) => commands.run(args, { ui, window }) };
	}

	test("asks first, naming the folder and the cost, then waits for the next prompt", async () => {
		const { cwd, follower, notes, asked, run, offered } = await followSetup();
		await run("follow");
		expect(offered()).toBe(1);
		expect(asked).toEqual([`🧭 Follow a task in ${cwd}?\nSay what you want done and wander off. The agent picks the checks that prove it, and if it stops before they pass I'll send it back, for as long as that helps. Each time costs an extra agent turn, 20 at most. It gets no new permissions.`]);
		expect(follower.folder).toBe(cwd);
		expect(follower.active).toBe(false);
		await run("follow");
		expect(notes.at(-1)).toContain("Ready to follow a task");
		expect(asked).toHaveLength(1);
		await run("follow off");
		expect(notes.at(-1)).toStartWith("👋");
		expect(follower.folder).toBeUndefined();
		await run("follow off");
		expect(notes.at(-1)).toStartWith("Nothing is being followed");
	});

	test("joins a run that is going", async () => {
		const { follower, notes, run } = await followSetup({ running: true });
		await run("follow");
		expect(follower.active).toBe(true);
		await run("follow");
		expect(notes.at(-1)).toStartWith("🧭 Following the task");
	});

	test.each([
		["a no", { answer: false }, "👍 Not following anything", 1],
		["no Plus", { plus: false }, "is part of Plus", 0],
		["no Git", { git: false }, "Git", 0],
		["a window devices don't list", { problem: "unlisted" as const }, "needs an agent window", 0],
		["an agent without the hook", { problem: "old_agent" as const }, "Update it", 0],
	])("%s starts nothing and says what to do", async (_name, options, says, dialogs) => {
		const { follower, notes, asked, run } = await followSetup(options);
		await run("follow");
		expect(notes.at(-1)).toContain(says);
		expect(asked).toHaveLength(dialogs);
		expect(follower.folder).toBeUndefined();
	});

	test("the log names a reminder without the command", async () => {
		const state = await testState();
		appendAudit(state.home, { at: new Date().toISOString(), kind: "reminder", deviceId: "", device: "", sessionId: "s", project: "proj", outcome: "reminded" });
		const { ctx, notes } = fakeUi();
		await new PagerCommands(state, new RequestBook({ hostId: "h", hostName: "Test Mac" }), fakeBridge(), FAST_TIMING).run("log", ctx);
		expect(notes[0]!.text).toContain("This computer → proj · sent the agent back to finish its task");
		expect(notes[0]!.text).not.toContain("npm");
	});
});

describe("/pager copy", () => {
	test("says when a device paired in words, not dates, for the first week", () => {
		const now = new Date(2026, 11, 9, 15, 0);
		expect(sinceDay(new Date(2026, 11, 9, 8, 0).toISOString(), now)).toBe("today");
		expect(sinceDay(new Date(2026, 11, 8, 23, 0).toISOString(), now)).toBe("yesterday");
		expect(sinceDay(new Date(2026, 11, 5, 12, 0).toISOString(), now)).toBe("4 days ago");
		expect(sinceDay(new Date(2026, 10, 1, 12, 0).toISOString(), now)).toStartWith("on ");
	});

	test("cheers a device answer the same way in both harnesses", () => {
		expect(answeredOnMessage("Watch")).toBe("📟 Answered on Watch. Carrying on!");
	});

	test("lines the usage up so the descriptions form one column", () => {
		const rows = PAGER_USAGE.split("\n").filter(line => line.startsWith("  /pager "));
		expect(rows.length).toBe(14);
		const starts = rows.map(row => /^ {2}\/pager .*? {2,}(?=\S)/.exec(row)![0].length);
		expect(new Set(starts).size).toBe(1);
	});
});

describe("prompt previews", () => {
	test("a prompt can't steer the terminal it is shown in", async () => {
		const { promptPreview } = await import("../../../core/prompts");
		expect(promptPreview("Fix it\u001b[2J\u001b[31m now\r\nplease‮")).toBe("Fix it [2J [31m now please");
		expect(promptPreview("x".repeat(100), 10)).toBe("xxxxxxxxx…");
	});
});
