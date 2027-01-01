import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { answeredOnMessage, approvalAnsweredMessage, closestCommand, PAGER_USAGE, PagerCommands, pagerCompletions, pairedMessage, pairedNextSteps, pairingUrl, projectNames, SETTING_KEYS, sinceDay, welcomeMessage } from "../../../core/commands";
import type { PagerBridge, PagerWindow } from "../../../core/commands";
import { Follower } from "../../../core/follow";
import { LaunchStore } from "../../../core/launch";
import { ProjectStore } from "../../../core/projects";
import { appendAudit } from "../../../core/prompts";
import type { WireFollow } from "../../../core/protocol";
import { RequestBook } from "../../../core/requests";
import { defaultSettings, HostState } from "../../../core/state";
import { ompPagerUI } from "../../../omp/ui";
import { practiceAnsweredMessage, practiceQuestion, practiceUnansweredMessage, routeFix, routeOf } from "../../../core/practice";
import { FAST_TIMING, tempHome, TestDevice, testState, waitFor } from "../../helpers";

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
		expect(allowed).toContain("The first prompt from iPhone hands this computer its prompt key, after Face ID (an Apple Watch: unlocked on your wrist).");
		expect(state.promptsOn()).toBe(true);
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("🎙️ can prompt");
		await commands.run("status", ui.ctx);
		expect(ui.sheet()).toMatch(/\/pager prompts +on +off +iPhone may send them/);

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
		expect(ui.sheet()).toMatch(/\/pager prompts +on +off +iPhone \(abcdef12\) may send them/);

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

	test("projects: the folders a device can start a session in", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("projects", ui.ctx);
		expect(ui.notes.pop()!.text).toBe("📂 No folders yet. Each folder you run Oh My Pi or Pi in lands here, and then your iPhone can start a session in it.");

		const work = tempHome();
		const api = path.join(work, "shop-api");
		const site = path.join(work, "site");
		fs.mkdirSync(api);
		fs.mkdirSync(site);
		const projects = new ProjectStore(state.home);
		projects.record(site, "pi");
		projects.record(api, "omp");
		projects.record(api, "pi");
		await commands.run("projects", ui.ctx);
		const listed = ui.notes.pop()!.text;
		expect(listed).toContain("📂 Folders your iPhone can start a session in, latest first");
		expect(listed).toMatch(new RegExp(`shop-api +${api} · Pi and Oh My Pi · used today\\n +site +${site} · Pi · used today`));
		expect(listed).toContain("Your iPhone sees the names, never the paths.");
		// Who can start one is said plainly, whatever the state.
		expect(listed).toContain("No device may start one yet: /pager allow <name> lets an iPhone or Apple Watch send prompts and start sessions.");
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		state.allowPrompts("iPhone", true);
		await commands.run("projects", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Prompts are off, so nothing starts until /pager prompts on.");
		state.updateConfig({ prompts: true });
		await commands.run("projects", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("iPhone can start one, with Face ID each time (an Apple Watch: unlocked on your wrist).");
		expect(projectNames(state.home)).toEqual(["shop-api", "site"]);
		expect(projectNames(undefined)).toEqual([]);

		await commands.run("projects forget", ui.ctx);
		expect(ui.notes.pop()!).toMatchObject({ level: "warning", text: "Which folder? /pager projects forget <name>, with a name from /pager projects." });
		await commands.run("projects forget nope", ui.ctx);
		expect(ui.notes.pop()!.text).toContain('No folder on the list goes by "nope".');
		await commands.run("projects forget Shop-API", ui.ctx);
		expect(ui.notes.pop()!.text).toBe(`🧹 Forgot ${api}. Your iPhone won't offer it anymore. Run an agent there again and it's back.`);
		expect(projects.list().map(project => project.name)).toEqual(["site"]);
		await commands.run("projects tidy", ui.ctx);
		expect(ui.notes.pop()!.level).toBe("warning");

		// Allowing a device says it can start sessions too.
		await commands.run("allow iPhone", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("it can start a new session in a folder you've worked in here (/pager projects)");
	});

	test("status and the log show the sessions a device started", async () => {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const open = ["pp-shop-api-1a2b"];
		const commands = new PagerCommands(state, book, fakeBridge(), FAST_TIMING, undefined, undefined, { names: async () => open, attach: name => `tmux -L pied-pager attach -t ${name}` });
		cleanup.push(() => commands.dispose());
		const ui = fakeUi();
		await commands.run("status", ui.ctx);
		expect(ui.sheet()).not.toContain("Started from your devices");

		const launches = new LaunchStore(state.home);
		const at = new Date().toISOString();
		launches.add({ launchId: "l-1", name: "pp-shop-api-1a2b", deviceId: "d-1", device: "iPhone", project: "shop-api", agent: "omp", at });
		launches.add({ launchId: "l-2", name: "pp-site-closed", deviceId: "d-1", device: "iPhone", project: "site", agent: "pi", at });
		await commands.run("status", ui.ctx);
		const sheet = ui.sheet()!;
		expect(sheet).toContain("Started from your devices and still open (1):");
		expect(sheet).toMatch(/shop-api · Oh My Pi, from iPhone +tmux -L pied-pager attach -t pp-shop-api-1a2b/);
		expect(sheet).not.toContain("pp-site-closed");
		expect(sheet).toContain("Paste a command to sit down at that session.");

		const entry = { at, deviceId: "d-1", device: "iPhone", sessionId: "" };
		appendAudit(state.home, { ...entry, kind: "launch", project: "shop-api", agent: "omp", outcome: "starting", chars: 12 });
		appendAudit(state.home, { ...entry, kind: "launch", project: "shop-api", agent: "pi", outcome: "failed" });
		appendAudit(state.home, { ...entry, kind: "launch", agent: "omp", outcome: "unknown_project", chars: 3 });
		appendAudit(state.home, { ...entry, kind: "launch", project: "shop-api", agent: "omp", outcome: "too_many", chars: 3 });
		appendAudit(state.home, { ...entry, kind: "launch", agent: "omp", outcome: "device_not_allowed", chars: 3 });
		appendAudit(state.home, { ...entry, kind: "end", sessionId: "s-1", project: "shop-api", outcome: "ended" });
		await commands.run("log", ui.ctx);
		const lines = ui.notes.pop()!.text.split("\n").filter(line => line.includes("iPhone")).map(line => line.replace(/^.*?iPhone/, "iPhone"));
		expect(lines).toEqual([
			"iPhone → shop-api · ended the session",
			"iPhone · refused: not allowed",
			"iPhone → shop-api · refused: five phone-started sessions are open",
			"iPhone · refused: folder not on the list",
			"iPhone → shop-api · the session didn't start (Pi)",
			"iPhone → shop-api · started a session (Oh My Pi)",
		]);

		// A change of model names the model and the level asked for, and says why one was refused.
		const model = { ...entry, kind: "model" as const, sessionId: "s-1", project: "shop-api" };
		appendAudit(state.home, { ...model, outcome: "switched", model: "anthropic/claude-opus", thinking: "high" });
		appendAudit(state.home, { ...model, outcome: "switched", thinking: "low" });
		appendAudit(state.home, { ...model, outcome: "no_auth", model: "openai/gpt" });
		appendAudit(state.home, { ...model, outcome: "unknown_model", model: "openai/nope" });
		appendAudit(state.home, { ...model, outcome: "failed", model: "anthropic/claude-opus" });
		appendAudit(state.home, { ...model, outcome: "prompts_off", thinking: "max" });
		await commands.run("log", ui.ctx);
		const changes = ui.notes.pop()!.text.split("\n").filter(line => line.includes("iPhone")).map(line => line.replace(/^.*?iPhone/, "iPhone"));
		expect(changes.slice(0, 6)).toEqual([
			"iPhone → shop-api · model change refused: prompts off (thinking max)",
			"iPhone → shop-api · model change refused: the agent couldn't switch (anthropic/claude-opus)",
			"iPhone → shop-api · model change refused: the agent has no such model (openai/nope)",
			"iPhone → shop-api · model change refused: not signed in to that model here (openai/gpt)",
			"iPhone → shop-api · set thinking to low",
			"iPhone → shop-api · switched the model to anthropic/claude-opus, thinking high",
		]);

		// A compaction says how it ended, or why it never began.
		const compact = { ...entry, kind: "compact" as const, sessionId: "s-1", project: "shop-api" };
		for (const outcome of ["compacted", "cancelled", "failed", "nothing_to_compact", "busy", "device_not_allowed", "session_ended"]) appendAudit(state.home, { ...compact, outcome });
		await commands.run("log", ui.ctx);
		const compactions = ui.notes.pop()!.text.split("\n").filter(line => line.includes("iPhone")).map(line => line.replace(/^.*?iPhone/, "iPhone"));
		expect(compactions.slice(0, 7)).toEqual([
			"iPhone → shop-api · compaction refused: session ended",
			"iPhone → shop-api · compaction refused: not allowed",
			"iPhone → shop-api · compaction refused: the session was busy",
			"iPhone → shop-api · asked to compact the session: nothing to compact yet",
			"iPhone → shop-api · tried to compact the session, and the agent couldn't",
			"iPhone → shop-api · started compacting the session, then it was stopped",
			"iPhone → shop-api · compacted the session",
		]);
	});

	test("devices, unpair and status", async () => {
		const { state, commands, released } = await setup();
		const ui = fakeUi();
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Nothing paired yet");
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await commands.run("devices", ui.ctx);
		const listed = ui.notes.pop()!.text;
		expect(listed).toContain("📱 1 paired device\n");
		expect(listed).toMatch(/ {2}iPhone {3}abcdef12 · paired today/);
		expect(listed).toContain("To unpair one: /pager unpair <name>");
		await commands.run("unpair", ui.ctx);
		const which = ui.notes.pop()!;
		expect(which.level).toBe("warning");
		expect(which.text).toContain("Which device should go? /pager unpair <name or id>. Paired now: iPhone.");
		await commands.run("unpair ipad", ui.ctx);
		expect(ui.notes.pop()!.text).toContain('No paired device goes by "ipad"');
		// The older name still works: apps and notes from before quote it.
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
		expect(unknown).toContain(`/pager doesn't know "bogus". Here's what it can do:`);
		expect(unknown).toContain("/pager pair");
		// A near miss is told what it probably meant.
		await commands.run("stauts", ui.ctx);
		expect(ui.sheet()).toContain(`/pager doesn't know "stauts". Did you mean /pager status? Here's what it can do:`);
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
		expect(pagerCompletions("", devices)!.map(item => item.value)).toEqual(["pair", "try", "status", "devices", "unpair ", "allow ", "disallow ", "listen ", "prompts ", "summaries ", "push ", "update ", "reset ", "projects ", "follow ", "sudo ", "log", "help"]);
		expect(pagerCompletions("projects ", devices)!.map(item => item.value)).toEqual(["projects forget "]);
		expect(pagerCompletions("projects forget ", devices, [], ["shop-api", "Site"])!.map(item => item.value)).toEqual(["projects forget shop-api", "projects forget Site"]);
		expect(pagerCompletions("projects forget si", devices, [], ["shop-api", "Site"])!.map(item => item.value)).toEqual(["projects forget Site"]);
		expect(pagerCompletions("projects forget x", devices, [], ["shop-api"])).toBeNull();
		expect(pagerCompletions("allow ", devices)!.map(item => item.value)).toEqual(["allow David's iPhone", "allow Watch"]);
		expect(pagerCompletions("disallow da", devices)!.map(item => item.value)).toEqual(["disallow David's iPhone"]);
		expect(pagerCompletions("prompts o", devices)!.map(item => item.value)).toEqual(["prompts on", "prompts off"]);
		expect(pagerCompletions("update ", devices)!.map(item => item.value)).toEqual(["update auto", "update notify", "update off"]);
		expect(pagerCompletions("summaries o", devices)!.map(item => item.value)).toEqual(["summaries on", "summaries off"]);
		expect(pagerCompletions("summaries of", devices)!.map(item => item.value)).toEqual(["summaries off"]);
		expect(pagerCompletions("push ", devices)!.map(item => item.value)).toEqual(["push setup ", "push test"]);
		expect(pagerCompletions("push t", devices)!.map(item => item.value)).toEqual(["push test"]);
		expect(pagerCompletions("pair c", devices)!.map(item => item.value)).toEqual(["pair cancel"]);
		expect(pagerCompletions("try ", devices)!.map(item => item.value)).toEqual(["try cancel"]);
		expect(pagerCompletions("un", devices)!.map(item => item.label)).toEqual(["unpair <name>"]);
		expect(pagerCompletions("re", devices)!.map(item => item.label)).toEqual(["reset [setting|all]"]);
		expect(pagerCompletions("reset ", devices)!.map(item => item.value)).toEqual(["reset all", ...SETTING_KEYS.map(key => `reset ${key}`)]);
		expect(pagerCompletions("reset p", devices)!.map(item => item.value)).toEqual(["reset prompts", "reset pushPreview", "reset port"]);
		expect(pagerCompletions("x", devices)).toBeNull();
		expect(pagerCompletions("revoke ", devices)!.map(item => item.value)).toEqual(["revoke David's iPhone", "revoke Watch"]);
		expect(pagerCompletions("unpair ", devices)!.map(item => item.value)).toEqual(["unpair David's iPhone", "unpair Watch"]);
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
		// Tailscale keeps its capital mid-sentence.
		await commands.run("listen tailscale", ui.ctx);
		expect(ui.notes.pop()!.text).toStartWith("📡 Now listening on tailscale: Tailscale only");
		await commands.run("listen lan", ui.ctx);
		ui.notes.pop();
		expect(changed.text).toContain("at https://100.70.0.1:47474, https://192.168.1.5:47474.");
		expect(set).toEqual(["lan", "tailscale", "lan"]);
		expect(state.listenSetting()).toBe("lan");

		await commands.run("listen lan", ui.ctx);
		expect(ui.notes.pop()!.text).toStartWith("📡 Already listening on lan");
		expect(set).toEqual(["lan", "tailscale", "lan"]);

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
		expect(set).toEqual(["lan", "tailscale", "lan", "192.168.1.5"]);
		expect(state.listenSetting()).toBe("192.168.1.5");

		// The same setting again retries a device port that couldn't open.
		urls = [];
		await commands.run("listen 192.168.1.5", ui.ctx);
		expect(set).toEqual(["lan", "tailscale", "lan", "192.168.1.5", "192.168.1.5"]);
	});
});

describe("/pager status settings and /pager reset", () => {
	/** A computer as a fresh install leaves it, with a bridge that follows `listen` like the serving window. */
	async function fresh(confirm?: boolean) {
		const state = await HostState.open(tempHome());
		const set: string[] = [];
		const bridge: PagerBridge = { ...fakeBridge(), listen: async setting => void (state.updateConfig({ listen: setting }), set.push(setting)) };
		const commands = new PagerCommands(state, new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName }), bridge, FAST_TIMING);
		commands.addresses = () => ["192.168.1.5"];
		cleanup.push(() => commands.dispose());
		const notes: { text: string; level: string }[] = [];
		const asked: string[] = [];
		const ui = {
			notify: (text: string, level: string) => void notes.push({ text, level }),
			setPanel: () => {},
			...(confirm === undefined ? {} : { confirm: async (title: string, message: string) => (asked.push(`${title}\n${message}`), confirm) }),
		};
		const edit = (change: Record<string, unknown>) => {
			const file = path.join(state.home, "config.json");
			fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
		};
		return { state, set, notes, asked, edit, run: (args: string) => commands.run(args, { ui }) };
	}

	test("status lists every setting with what it is now and what it is by default", async () => {
		const { state, notes, run, edit } = await fresh();
		await run("status");
		const status = notes.pop()!.text;
		expect(status).toContain("Settings, shared by every agent window on this computer");
		expect(status).toMatch(/\n {2,}Now +Default\n/);
		expect(status).toMatch(/ {2}\/pager listen +auto +auto +Tailscale, else this computer only\n/);
		expect(status).toMatch(/ {2}\/pager prompts +off +off +no device may send one\n/);
		expect(status).toMatch(/ {2}\/pager summaries +on +on +written by a small model\n/);
		expect(status).toMatch(/ {2}\/pager update +auto +auto +new versions install on their own\n/);
		expect(status).toContain(`  Keys in ${path.join(state.home, "config.json")}:`);
		expect(status).toMatch(/ {2}pushPreview +true +true +banners quote the question\n/);
		expect(status).toMatch(/ {2}finishBannerSeconds +30 +30 +banner when a longer run finishes\n/);
		expect(status).toMatch(/ {2}port +47474 +47474 +where your devices connect\n/);
		expect(status).toMatch(/ {2}launchCommands +not set +not set /);
		// The name is the one long value nearly everyone has, so its row stands outside the columns, last.
		expect(status).toMatch(/ {2}hostName +"[^"]+" {3}the name your devices show\n\n/);
		// Rows stay inside a terminal 80 columns wide, where a wrapped row would break the table.
		for (const row of status.split("\n").filter(line => /^ {2}(\/pager |[a-z][A-Za-z]+ {2})/.test(line) && !line.includes("hostName"))) expect(row.length).toBeLessThanOrEqual(80);
		// Every setting has a row, under the command that changes it or its key in the file.
		for (const key of SETTING_KEYS) expect(status).toMatch(new RegExp(`\\n {2}(/pager ${key.replace(/s$/, "")}s?|${key}) `));
		expect(status).toContain("Every setting is at its default.");

		// Changes made here, in another window or by hand all show, beside the default they left.
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await run("allow iphone");
		await run("summaries off");
		edit({ finishBannerSeconds: 0, summaryModel: "anthropic/claude-haiku-with-a-long-name", launchCommands: { omp: ["/opt/homebrew/bin/omp"] } });
		await run("status");
		const changed = notes.pop()!.text;
		expect(changed).toMatch(/\/pager prompts +on +off +iPhone may send them\n/);
		expect(changed).toMatch(/\/pager summaries +off +on +rows show the agent's last words\n/);
		expect(changed).toMatch(/finishBannerSeconds +0 +30 +no banner when a run finishes\n/);
		expect(changed).toMatch(/summaryModel +"anthropic\/claude-h… +"" +writes the session summaries\n/);
		expect(changed).toMatch(/launchCommands +\{"omp":\["\/opt\/homeb… +not set +starts sessions from your iPhone\n/);
		expect(changed).toContain("Not at their defaults: prompts, summaries, summaryModel, finishBannerSeconds, and launchCommands. /pager reset puts them back, and asks first.");
	});

	test("a port or name changed in the file says it waits for a restart, and the name never counts as changed", async () => {
		const { notes, run, edit } = await fresh();
		edit({ port: 50123, hostName: "Studio" });
		await run("status");
		const status = notes.pop()!.text;
		expect(status).toMatch(/port +50123 +47474 +after a restart \(still 47474 here\)\n/);
		expect(status).toMatch(/hostName +"Studio" {3}after a restart \(still "[^"]+" here\)\n/);
		expect(status).toContain("Not at its default: port. /pager reset puts it back, and asks first.");
	});

	test("reset asks first, says what it means, and leaves pairings and allowances alone", async () => {
		const { state, set, notes, asked, run, edit } = await fresh(true);
		await run("reset");
		expect(notes.pop()!.text).toContain("Every setting is already at its default");
		expect(asked).toHaveLength(0);

		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await run("allow iphone");
		await run("listen lan");
		state.updateConfig({ updates: "notify" });
		edit({ port: 50123, hostName: "Studio", pushPreview: false });
		notes.length = 0;
		await run("reset");
		expect(asked).toEqual([
			"↩️ Put 5 settings back to their defaults?\nThat takes listen from lan to auto, prompts from on to off, updates from notify to auto, pushPreview from false to true, and port from 50123 to 47474. " +
				"Tailscale isn't running, so on auto only this computer can connect until it is. " +
				"With prompts off, no device can send one until /pager prompts on. The devices you allowed stay allowed. " +
				"The new port applies once your agent windows restart. Your devices saved the old port when they paired, so pair them again after that: /pager pair. " +
				"Paired devices stay paired, and nothing else is touched.",
		]);
		const done = notes.pop()!.text;
		expect(done).toStartWith("↩️ Back to their defaults: listen (auto), prompts (off), updates (auto), pushPreview (true), and port (47474).");
		expect(done).toContain("Your devices reach this computer at https://127.0.0.1:47474.");
		expect(set).toEqual(["lan", "auto"]);
		expect(state.settings()).toEqual({ ...defaultSettings(), hostName: "Studio" });
		expect(state.pushPreview()).toBe(true);
		// The window goes on serving on the port it opened; the device and its allowance are untouched.
		expect(state.config.port).toBe(47474);
		expect(state.device("abcdef123456")?.prompts?.allowed).toBe(true);
		await run("status");
		expect(notes.pop()!.text).toMatch(/\/pager prompts +off +off +allowed when on: iPhone\n/);
	});

	test("a no changes nothing", async () => {
		const { state, notes, asked, run } = await fresh(false);
		await run("summaries off");
		await run("reset");
		expect(asked).toHaveLength(1);
		expect(asked[0]).toStartWith("↩️ Put 1 setting back to its default?\nThat takes summaries from off to on.");
		expect(notes.pop()!.text).toContain("Nothing changed");
		expect(state.summariesOn()).toBe(false);
	});

	test("where nothing can ask, reset shows the plan and reset all carries it out", async () => {
		const { state, notes, run } = await fresh();
		await run("summaries off");
		state.updateConfig({ updates: "off" });
		await run("reset");
		const plan = notes.pop()!.text;
		expect(plan).toStartWith("↩️ /pager reset all would put 2 settings back: summaries from off to on and updates from off to auto.");
		expect(plan).toContain("Run /pager reset all to do it, or /pager reset <setting> for just one.");
		expect(state.summariesOn()).toBe(false);
		await run("reset all");
		expect(notes.pop()!.text).toBe("↩️ Back to their defaults: summaries (on) and updates (auto).");
		expect(state.settings()).toEqual(defaultSettings());
	});

	test("reset takes one setting by its key or its command's name, and the name only when asked for it", async () => {
		const { state, notes, asked, run, edit } = await fresh(true);
		await run("summaries off");
		state.updateConfig({ updates: "notify" });
		edit({ hostName: "Studio" });
		await run("reset summaries");
		expect(notes.pop()!.text).toBe("↩️ Back to its default: summaries (on).");
		expect(state.summariesOn()).toBe(true);
		await run("reset summaries");
		expect(notes.pop()!.text).toBe("👍 summaries is already at its default (on). Nothing changed.");
		await run("reset UPDATE");
		expect(notes.pop()!.text).toBe("↩️ Back to its default: updates (auto).");
		await run("reset volume");
		const unknown = notes.pop()!;
		expect(unknown.level).toBe("warning");
		expect(unknown.text).toContain('No setting goes by "volume".');
		// Naming one never asks, and "all" never renames this computer.
		expect(asked).toHaveLength(0);
		await run("reset all");
		expect(notes.pop()!.text).toContain("Every setting is already at its default");
		expect(state.settings().hostName).toBe("Studio");
		await run("reset hostName");
		expect(notes.pop()!.text).toContain("The new hostName applies once your agent windows restart.");
		expect(state.settings().hostName).toBe(defaultSettings().hostName);
	});
});

describe("/pager pair, what comes next", () => {
	async function pairWith(names: [deviceId: string, name: string][], redeemer: "panel" | "companion" = "panel") {
		const { state, commands } = await setup();
		for (const [deviceId, name] of names.slice(1)) state.addDevice({ deviceId, name, publicKey: "k", pairedAt: new Date(Date.now() - 60_000).toISOString() });
		const ui = fakeUi();
		await commands.run("pair", ui.ctx);
		const code = ui.widgets.get("pied-pager-pair")!.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		const [deviceId, name] = names[0]!;
		// A companion pairs with a code its iPhone asked the computer for, never the one on the panel.
		redeem(state, redeemer === "panel" ? code : state.createPairingCode().code, deviceId, name);
		const note = await waitFor(() => ui.notes.find(found => found.text.includes("Pied Pager is paired with")));
		return { state, note: note.text.split("\n") };
	}

	test("the terminal offers the practice question and, apart from it, the one optional command that allows prompts", async () => {
		const { state, note } = await pairWith([["phone-0001", "David's iPhone"]]);
		expect(note.slice(1)).toEqual([
			"",
			'Try it: /pager try sends a practice question ("Tea or coffee?") to answer there.',
			"",
			"Optional: to send follow-up prompts from David's iPhone too, run",
			"  /pager allow David's iPhone",
		]);
		// Pairing gave it nothing more: prompts still take the command.
		expect(state.devices()[0]!.prompts).toBeUndefined();
		expect(state.promptsOn()).toBe(false);
	});

	test("two devices of one name get the label /pager allow can tell apart", async () => {
		const { note } = await pairWith([
			["aaaa1111-0000", "iPhone"],
			["bbbb2222-0000", "iPhone"],
		]);
		expect(note.at(-1)).toBe("  /pager allow iPhone (aaaa1111)");
	});

	test("a Watch that paired through its iPhone is not offered prompts", async () => {
		const { note } = await pairWith([["watch-0001", "David's Watch"]], "companion");
		expect(note.join("\n")).toContain("/pager try");
		expect(note.join("\n")).not.toContain("/pager allow");
	});

	test("without a device to name, only the practice question is offered", () => {
		expect(pairedNextSteps()).toEqual(["", 'Try it: /pager try sends a practice question ("Tea or coffee?") to answer there.']);
	});
});

describe("/pager try", () => {
	/** A window with one paired iPhone that can sign answers, and a bridge that says where it listens. */
	async function practice(urls = ["https://100.101.1.2:47474"], note?: string) {
		const state = await testState();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge: PagerBridge = { ...fakeBridge(), urls: () => urls, status: () => ({ role: "leader", urls, ...(note ? { note } : {}) }) };
		const commands = new PagerCommands(state, book, bridge, FAST_TIMING);
		cleanup.push(() => commands.dispose());
		const phone = await TestDevice.create("David's iPhone");
		const pair = (device: TestDevice) => {
			state.addDevice({ deviceId: device.deviceId, name: device.name, publicKey: device.publicKey, pairedAt: new Date().toISOString() });
			return state.devices().find(paired => paired.deviceId === device.deviceId)!;
		};
		const paired = pair(phone);
		const ui = fakeUi();
		const panel = () => ui.widgets.get("pied-pager-practice");
		return { state, book, commands, phone, paired, pair, ui, panel };
	}

	test("with nothing paired it points at /pager pair", async () => {
		const { commands } = await setup();
		const ui = fakeUi();
		await commands.run("try", ui.ctx);
		expect(ui.notes).toEqual([{ text: "📱 Nothing is paired yet, so there's nobody to ask. Run /pager pair, scan the code with your iPhone, then /pager try.", level: "warning" }]);
		expect(ui.widgets.size).toBe(0);
	});

	test("when no device can reach this computer it says why, and asks nothing", async () => {
		const { commands, book, ui } = await practice([], "Tailscale isn't running, so devices can't connect.");
		await commands.run("try", ui.ctx);
		expect(ui.notes[0]!.level).toBe("error");
		expect(ui.notes[0]!.text).toContain("a practice question would go nowhere");
		expect(ui.notes[0]!.text).toContain("Tailscale isn't running");
		expect(book.open()).toEqual([]);
	});

	test("it asks on the usual path, marked as practice, and one accepted answer ends it", async () => {
		const { commands, book, phone, paired, pair, ui, panel } = await practice();
		await commands.run("try", ui.ctx);
		const [request] = book.open();
		expect(request).toMatchObject({ practice: true, revision: 1, expiresAt: null, origin: { project: "Practice", subagent: false } });
		expect(request!.kind).toBeUndefined();
		expect(request!.form.fields).toMatchObject([{ kind: "choice", question: "Tea or coffee?", other: false, options: [{ value: "tea", label: "Tea", checked: false }, { value: "coffee", label: "Coffee", checked: false }] }]);
		expect(panel()![0]).toBe('🍵 A practice question is on its way to David\'s iPhone: "Tea or coffee?"');
		expect(panel()!.join("\n")).toContain("Your agent never sees this one");
		expect(panel()!.join("\n")).toContain("Press Esc or run /pager try cancel");
		// Notifications aren't on for this phone, so no banner is promised.
		expect(panel()!.join("\n")).toContain("No banner for this one");

		// An answer that isn't one of the two leaves it open.
		const wrong = await book.submit(await phone.submission(request!.requestId, 1, { drink: "water" }), paired);
		expect(wrong).toMatchObject({ status: "rejected", reason: "invalid_answer" });
		expect(book.open()).toHaveLength(1);

		const answer = await phone.submission(request!.requestId, 1, { drink: "coffee" }, "first");
		const receipt = await book.submit(answer, paired);
		expect(receipt).toMatchObject({ status: "accepted", acceptedBy: { kind: "device", deviceName: "David's iPhone" } });
		expect(panel()).toBeUndefined();
		expect(ui.inputs.size).toBe(0);
		expect(ui.notes.map(note => note.text)).toEqual([practiceAnsweredMessage({ drink: "coffee" }, "David's iPhone", "tailscale")]);
		expect(ui.notes[0]!.text).toStartWith("☕ Coffee it is, answered on David's iPhone.");

		// A repeat of the same send gets the same receipt; a late answer from the Watch is turned away. Neither says a second thing.
		expect(await book.submit(answer, paired)).toEqual(receipt);
		const watch = await TestDevice.create("David's Watch");
		const late = await book.submit(await watch.submission(request!.requestId, 1, { drink: "tea" }), pair(watch));
		expect(late).toMatchObject({ status: "rejected", reason: "already_answered" });
		expect(ui.notes).toHaveLength(1);
		// Nothing about prompting changed along the way.
		expect(paired.prompts).toBeUndefined();
	});

	test("it promises a banner only to a phone that turned notifications on", async () => {
		const { state, commands, paired, ui, panel } = await practice();
		state.setPush(paired.deviceId, { token: "ab".repeat(32), environment: "production", topic: "com.thecookielab.piedpager", relay: "ppr1.id.secret", updatedAt: "" });
		await commands.run("try", ui.ctx);
		expect(panel()!.join("\n")).toContain("A banner rings if Plus or its free preview is on. Either way it's waiting in the app, and answering there is free.");
		// With this computer's own key, Plus has no say in it.
		state.saveApns({ teamId: "TEAM123456", keyId: "KEY1234567", privateKey: "key" });
		await commands.run("try", ui.ctx);
		expect(panel()!.join("\n")).toContain("A banner is on its way too (this computer sends its own).");
		expect(panel()!.join("\n")).not.toContain("Plus");
	});

	test("Esc, /pager try cancel and /pager close each put it away, and it takes no answer after", async () => {
		const { commands, book, phone, paired, ui, panel } = await practice();
		await commands.run("try cancel", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("No practice question is out");

		await commands.run("try", ui.ctx);
		const first = book.open()[0]!;
		expect(ui.press("\x1b")).toBe(true);
		expect(panel()).toBeUndefined();
		expect(ui.notes.pop()!.text).toBe("👋 Practice question put away. /pager try sends another whenever you like.");
		expect(book.get(first.requestId)!.state).toBe("cancelled");
		expect(await book.submit(await phone.submission(first.requestId, 1, { drink: "tea" }), paired)).toMatchObject({ status: "rejected", reason: "cancelled" });
		expect(ui.notes).toEqual([]);

		await commands.run("try", ui.ctx);
		await commands.run("try cancel", ui.ctx);
		expect(book.open()).toEqual([]);
		expect(ui.notes.pop()!.text).toContain("👋 Practice question put away");

		await commands.run("try", ui.ctx);
		await commands.run("close", ui.ctx);
		expect(book.open()).toEqual([]);
		expect(panel()).toBeUndefined();
	});

	test("trying again replaces the one that is out with a fresh question", async () => {
		const { commands, book, ui, panel } = await practice();
		await commands.run("try", ui.ctx);
		const first = book.open()[0]!;
		await commands.run("try", ui.ctx);
		const open = book.open();
		expect(open).toHaveLength(1);
		expect(open[0]!.requestId).not.toBe(first.requestId);
		expect(open[0]!.revision).toBe(1);
		expect(book.get(first.requestId)!.state).toBe("superseded");
		expect(panel()).toBeDefined();
		expect(ui.notes).toEqual([]);
	});

	test("it never touches the question a session has open", async () => {
		const { commands, book, ui } = await practice();
		const asked = book.publish({ question: practiceQuestion(), toolCallId: "t", sessionId: "session-1", project: "api", subagent: false, expiresAt: null }, () => {});
		await commands.run("try", ui.ctx);
		await commands.run("try cancel", ui.ctx);
		expect(book.open().map(request => request.requestId)).toEqual([asked.requestId]);
	});

	test("unanswered, it expires and says where to look, by what the computer listens on", async () => {
		const { commands, book, ui, panel } = await practice(["https://192.168.1.5:47474"]);
		await commands.run("try", ui.ctx);
		const request = book.open()[0]!;
		const note = await waitFor(() => ui.notes.find(found => found.text.startsWith("⌛")));
		expect(note.level).toBe("warning");
		expect(note.text).toBe(practiceUnansweredMessage(1, "local", []));
		expect(note.text).toContain("put the phone on the same Wi-Fi");
		expect(note.text).toContain("answering in the open app is free");
		expect(book.get(request.requestId)!.state).toBe("expired");
		expect(panel()).toBeUndefined();
		expect(ui.inputs.size).toBe(0);
	});

	test("a closing window takes it down without a word", async () => {
		const { commands, book, ui, panel } = await practice();
		await commands.run("try", ui.ctx);
		book.endAll();
		expect(panel()).toBeUndefined();
		expect(ui.notes).toEqual([]);
		commands.dispose();
	});

	test("what the answer proved depends on where this computer listens", () => {
		expect(routeOf(["https://100.101.1.2:47474"])).toBe("tailscale");
		expect(routeOf(["https://192.168.1.5:47474"])).toBe("local");
		expect(routeOf(["https://100.101.1.2:47474", "https://192.168.1.5:47474"])).toBe("both");
		expect(routeOf(["https://127.0.0.1:47474"])).toBe("this_computer");
		expect(practiceAnsweredMessage({ drink: "tea" }, "Watch", "tailscale")).toBe(
			"🍵 Tea it is, answered on Watch. That's the whole trip: this computer asked, your answer came back, and it counted once.\n\nReal questions travel the same way. It came over Tailscale, so it works wherever that device has Tailscale on.",
		);
		expect(practiceAnsweredMessage({ drink: "tea" }, "Watch", "local")).toContain("/pager listen tailscale");
		expect(practiceAnsweredMessage({ drink: "tea" }, "Watch", "both")).toContain("once more on cellular");
		// The fix names the choice and leaves it to the user: nothing here switches networks.
		for (const route of ["tailscale", "local", "both", "this_computer"] as const) expect(routeFix(route)).toMatch(/Tailscale/);
		// What the computer already knows is wrong comes first.
		expect(practiceUnansweredMessage(5, "this_computer", ["Tailscale isn't running, so only this computer can connect."])).toContain(
			"It never showed in the app      The phone can't reach this computer. Tailscale isn't running, so only this computer can connect.",
		);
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
		expect(rows.length).toBe(18);
		const starts = rows.map(row => /^ {2}\/pager .*? {2,}(?=\S)/.exec(row)![0].length);
		expect(new Set(starts).size).toBe(1);
	});

	test("groups the list by what you're doing, each command once", () => {
		const lines = PAGER_USAGE.split("\n");
		const headings = lines.filter(line => line !== "" && !line.startsWith(" ") && !line.startsWith("📟") && !line.startsWith("/pager"));
		expect(headings).toEqual(["Start here", "Your devices", "Settings", "Your sessions"]);
		const names = lines.filter(line => line.startsWith("  /pager ")).map(line => line.trim().split(" ")[1]);
		expect(new Set(names).size).toBe(names.length);
		expect(names.slice(0, 3)).toEqual(["pair", "try", "status"]);
		// Follow through's fine print belongs to /pager follow, not to a list of every command.
		expect(PAGER_USAGE).not.toContain("Git ignores");
		// No row wraps in a terminal 80 columns wide.
		for (const line of lines.slice(1)) expect(line.length).toBeLessThanOrEqual(80);
	});

	test("guesses the command a slip or a likely word meant", () => {
		expect(closestCommand("stat")).toBe("status");
		expect(closestCommand("pare")).toBe("pair");
		expect(closestCommand("devcies")).toBe("devices");
		expect(closestCommand("revok")).toBe("unpair");
		expect(closestCommand("s")).toBeUndefined();
		expect(closestCommand("bogus")).toBeUndefined();
	});

	test("says hello once per computer, and only while nothing is paired", async () => {
		const fresh = await HostState.open(tempHome());
		expect(welcomeMessage(fresh)).toContain("/pager pair");
		expect(welcomeMessage(fresh)).toBeUndefined();
		// Another window on the same computer has nothing to add.
		expect(welcomeMessage(await HostState.open(fresh.home))).toBeUndefined();
		const paired = await HostState.open(tempHome());
		paired.addDevice({ deviceId: "d-1", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		expect(welcomeMessage(paired)).toBeUndefined();
		// Unpairing later doesn't make someone new again.
		paired.revoke("d-1");
		expect(welcomeMessage(paired)).toBeUndefined();
	});
});

describe("prompt previews", () => {
	test("a prompt can't steer the terminal it is shown in", async () => {
		const { promptPreview } = await import("../../../core/prompts");
		expect(promptPreview("Fix it\u001b[2J\u001b[31m now\r\nplease‮")).toBe("Fix it [2J [31m now please");
		expect(promptPreview("x".repeat(100), 10)).toBe("xxxxxxxxx…");
	});
});
