import { afterEach, describe, expect, test } from "bun:test";
import { PagerCommands, pagerCompletions, pairedMessage, pairingUrl } from "../../core/commands";
import { Bridge } from "../../core/hub";
import { RequestBook } from "../../core/requests";
import { ompPagerUI } from "../../omp/ui";
import { TestDevice, testState, waitFor } from "../helpers";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function fakeUi() {
	const notes: { text: string; level: string }[] = [];
	const widgets = new Map<string, readonly string[]>();
	type Factory = () => { render(width: number): readonly string[] };
	const ctx = {
		ui: {
			notify: (text: string, level = "info") => notes.push({ text, level }),
			setWidget: (key: string, content: Factory | undefined) => {
				if (!content) return widgets.delete(key);
				// A plain line array would be cut at ten lines by OMP.
				expect(typeof content).toBe("function");
				widgets.set(key, content().render(80));
			},
		},
	};
	return { ctx: { ui: ompPagerUI(ctx as never) }, notes, widgets };
}

async function setup() {
	const state = await testState();
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	const bridge = await Bridge.create(state, book);
	const commands = new PagerCommands(state, book, bridge);
	cleanup.push(() => {
		commands.dispose();
		bridge.stop();
	});
	return { state, bridge, commands };
}

describe("/pager", () => {
	test("the pairing URL carries every address", () => {
		const url = new URL(
			pairingUrl({ hostId: "h", hostName: "Mac & Co", urls: ["http://a:1", "http://b:1"], code: "ABCD-EFGH", keyFingerprint: "f", expiresAt: "e" }),
		);
		expect(url.protocol).toBe("piedpager:");
		expect(url.searchParams.getAll("url")).toEqual(["http://a:1", "http://b:1"]);
		expect(url.searchParams.get("hostName")).toBe("Mac & Co");
	});

	test("pair shows a code, then celebrates the new device", async () => {
		const { state, bridge, commands } = await setup();
		const ui = fakeUi();
		await commands.run("pair", ui.ctx);
		const lines = ui.widgets.get("pied-pager-pair")!;
		expect(lines[0]).toContain("Scan with Pied Pager");
		// A blank row on each side of the QR code block keeps it apart from the text and the editor.
		expect(lines[1]).toBe("");
		expect(lines.at(-1)).toBe("");
		expect(lines.at(-2)).toContain("Host key");
		const codeLine = lines.find(line => line.startsWith("Or enter code"))!;
		const code = codeLine.split(" ")[3]!;

		const device = await TestDevice.create("David's Watch");
		expect((await device.pair(bridge.urls()[0]!, state.config.hostId, code)).status).toBe(200);
		await waitFor(() => ui.notes.find(note => note.text.includes("Pied Pager is paired with David's Watch")));
		expect(ui.widgets.size).toBe(0);

		// Pairing again keeps the device id; it is still celebrated.
		ui.notes.length = 0;
		await commands.run("pair", ui.ctx);
		const again = ui.widgets.get("pied-pager-pair")!.find(line => line.startsWith("Or enter code"))!.split(" ")[3]!;
		await Bun.sleep(5);
		expect((await device.pair(bridge.urls()[0]!, state.config.hostId, again)).status).toBe(200);
		await waitFor(() => ui.notes.find(note => note.text.includes("Pied Pager is paired with David's Watch")));
	});

	test("devices, revoke and status", async () => {
		const { state, commands } = await setup();
		const ui = fakeUi();
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("No paired devices");
		state.addDevice({ deviceId: "abcdef123456", name: "iPhone", publicKey: "k", pairedAt: new Date().toISOString() });
		await commands.run("devices", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("iPhone (abcdef12)");
		await commands.run("revoke", ui.ctx);
		expect(ui.notes.pop()!.level).toBe("warning");
		await commands.run("revoke iphone", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("Unpaired iPhone");
		await commands.run("", ui.ctx);
		const status = ui.notes.pop()!.text;
		expect(status).toContain("Devices connect to https://127.0.0.1:");
		expect(status).toContain("0 paired devices");
		await commands.run("bogus", ui.ctx);
		expect(ui.notes.pop()!.text).toContain("/pager pair");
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
		expect(pagerCompletions("", devices)!.map(item => item.value)).toEqual(["pair", "devices", "revoke ", "status", "push "]);
		expect(pagerCompletions("push ", devices)!.map(item => item.value)).toEqual(["push setup ", "push test"]);
		expect(pagerCompletions("push t", devices)!.map(item => item.value)).toEqual(["push test"]);
		expect(pagerCompletions("re", devices)!.map(item => item.label)).toEqual(["revoke <name>"]);
		expect(pagerCompletions("x", devices)).toBeNull();
		expect(pagerCompletions("revoke ", devices)!.map(item => item.value)).toEqual(["revoke David's iPhone", "revoke Watch"]);
		expect(pagerCompletions("unpair wa", devices)!.map(item => item.value)).toEqual(["unpair Watch"]);
		expect(pagerCompletions("revoke ", [])).toBeNull();
		expect(pagerCompletions("pair now", devices)).toBeNull();
	});
});
