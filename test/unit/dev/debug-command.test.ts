import { afterEach, describe, expect, test } from "bun:test";
import { debugEnabled, type PagerBridge, PagerCommands, pagerCompletions, pagerUsage } from "../../../core/commands";
import { RequestBook } from "../../../core/requests";
import { SimDevice } from "../../../dev/sim-device";
import { FAST_TIMING, testState, waitFor } from "../../helpers";

const saved = process.env.PIED_PAGER_DEBUG;
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	if (saved === undefined) delete process.env.PIED_PAGER_DEBUG;
	else process.env.PIED_PAGER_DEBUG = saved;
});

const bridge: PagerBridge = {
	start: async () => {},
	urls: () => ["https://127.0.0.1:47474"],
	status: () => ({ role: "leader", urls: ["https://127.0.0.1:47474"] }),
	listen: async () => {},
	keyFingerprint: "ab12",
	keyHash: "ab12",
	pushError: undefined,
	testPush: async () => [],
	releaseBadges: async () => {},
};

async function setup(paired = true) {
	const state = await testState();
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	const commands = new PagerCommands(state, book, bridge, FAST_TIMING);
	cleanup.push(() => commands.dispose(), () => book.endAll());
	const device = await SimDevice.create("Phone");
	if (paired) state.addDevice({ deviceId: device.deviceId, name: device.name, publicKey: device.publicKey, pairedAt: new Date().toISOString() });
	const notes: { text: string; level: string }[] = [];
	const panels: (readonly string[] | undefined)[] = [];
	const ui = { notify: (text: string, level: string) => notes.push({ text, level }), setPanel: (_key: string, lines?: readonly string[]) => panels.push(lines) };
	return { state, book, commands, device, notes, panels, ctx: { ui } };
}

describe("/pager debug", () => {
	test("doesn't exist unless PIED_PAGER_DEBUG=1", async () => {
		delete process.env.PIED_PAGER_DEBUG;
		expect(debugEnabled()).toBe(false);
		expect(pagerUsage()).not.toContain("debug");
		expect(pagerCompletions("deb", [])).toBeNull();
		const { commands, notes, ctx } = await setup();
		await commands.run("debug run", ctx);
		expect(notes.at(-1)!.text).toContain(`/pager doesn't know "debug"`);
	});

	test("with the flag: listed, and runs a starred ask against a device answer", async () => {
		process.env.PIED_PAGER_DEBUG = "1";
		expect(pagerUsage()).toContain("/pager debug");
		expect(pagerCompletions("deb", [])?.map(item => item.value)).toEqual(["debug"]);
		const { state, book, commands, device, notes, panels, ctx } = await setup();
		await commands.run("debug", ctx);
		expect(notes.at(-1)!.text).toContain("/pager debug run");

		await commands.run(`debug ask "Which database?" "Postgres,SQLite*"`, ctx);
		const request = await waitFor(() => book.open()[0]);
		expect(request.origin.project).toContain("test");
		await commands.run("debug run pick", ctx);
		expect(notes.at(-1)!.text).toContain("Already running");

		const paired = state.device(device.deviceId)!;
		const receipt = await book.submit(await device.submission(request, { q1: "SQLite" }), paired);
		expect(receipt.status).toBe("accepted");
		const done = await waitFor(() => notes.find(note => note.text.includes("passed")));
		expect(done.text).toBe("🎉 All 1 scenarios passed end to end.");
		expect(panels.at(-1)).toBeUndefined();
	});

	test("stop ends a run, and nothing paired means nothing to ask", async () => {
		process.env.PIED_PAGER_DEBUG = "1";
		const { book, commands, notes, ctx } = await setup();
		await commands.run("debug run pick multi", ctx);
		await waitFor(() => book.open()[0]);
		await commands.run("debug stop", ctx);
		await waitFor(() => notes.find(note => note.text.includes("Stopped before")));
		expect(book.open()).toEqual([]);

		const lonely = await setup(false);
		await lonely.commands.run("debug run", lonely.ctx);
		expect(lonely.notes.at(-1)!.text).toContain("Nothing is paired");
	});

	test("the window's session ending ends the run at once", async () => {
		process.env.PIED_PAGER_DEBUG = "1";
		const { book, commands, notes, panels, ctx } = await setup();
		await commands.run("debug run pick multi", ctx);
		await waitFor(() => book.open()[0]);
		// What startRuntime().shutdown() does.
		book.endAll();
		commands.dispose();
		await waitFor(() => notes.find(note => note.text.includes("Stopped before")));
		expect(book.open()).toEqual([]);
		expect(panels.at(-1)).toBeUndefined();
		// The next session can start a run straight away.
		await commands.run("debug run pick", ctx);
		expect(notes.at(-1)!.text).not.toContain("Already running");
	});
});
