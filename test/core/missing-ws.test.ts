import { afterAll, expect, test } from "bun:test";
import { PagerCommands } from "../../core/commands";
import { Bridge } from "../../core/hub";
import { RequestBook } from "../../core/requests";
import { optionalModules } from "../../core/serve";
import { testState } from "../helpers";

// The Node.js servers Pi uses, in a plugin folder where `bun install` never ran.
const before = process.env.PIED_PAGER_NODE_SERVERS;
process.env.PIED_PAGER_NODE_SERVERS = "1";
const realWs = optionalModules.ws;
optionalModules.ws = () =>
	Promise.reject(Object.assign(new Error("Cannot find package 'ws' from '/plugin/core/serve.ts'"), { code: "ERR_MODULE_NOT_FOUND" }));
afterAll(() => {
	optionalModules.ws = realWs;
	if (before === undefined) delete process.env.PIED_PAGER_NODE_SERVERS;
	else process.env.PIED_PAGER_NODE_SERVERS = before;
});

test("a missing ws install reaches /pager as setup guidance, not as a retry loop", async () => {
	const state = await testState();
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	const bridge = await Bridge.create(state, book);
	const commands = new PagerCommands(state, book, bridge);
	const notes: { text: string; level: string }[] = [];
	const ui = { notify: (text: string, level: string) => notes.push({ text, level }), setPanel() {} };
	try {
		await commands.run("pair", { ui });
		expect(notes.at(-1)!.level).toBe("error");
		expect(notes.at(-1)!.text).toContain('the "ws" package');
		expect(notes.at(-1)!.text).toContain("setup.sh");
		expect(bridge.status()).toMatchObject({ role: "offline" });
		expect(bridge.reach()).toBe("unreachable");

		await commands.run("status", { ui });
		expect(notes.at(-1)!.text).toMatch(/Reachable at +nowhere until setup is finished/);
		expect(notes.at(-1)!.text).toContain("setup.sh");
	} finally {
		commands.dispose();
		bridge.stop();
	}
});
