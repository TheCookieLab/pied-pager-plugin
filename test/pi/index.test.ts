import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import piedPager from "../../pi/index";
import { freePort, tempHome, waitFor } from "../helpers";

test("the Pi extension registers ask and /pager, starts lazily, and shuts down cleanly", async () => {
	const home = tempHome();
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ port: freePort(), listen: "loopback" }));
	process.env.PIED_PAGER_HOME = home;
	const tools: { name: string }[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const notes: string[] = [];
	const ctx = { hasUI: true, mode: "tui", sessionManager: { getSessionId: () => "s1" }, ui: { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} } };
	const pi = {
		registerTool: (tool: { name: string }) => tools.push(tool),
		registerCommand: (name: string, command: never) => commands.set(name, command),
		on: (event: string, handler: never) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	};
	try {
		piedPager(pi as never);
		expect(tools.map(tool => tool.name)).toEqual(["ask"]);
		expect([...commands.keys()]).toEqual(["pager"]);
		expect([...handlers.keys()].sort()).toEqual(["session_shutdown", "session_start"]);
		// Loading alone touches nothing on disk.
		expect(fs.readdirSync(home)).toEqual(["config.json"]);
		await handlers.get("session_start")![0]!({ reason: "startup" }, ctx);
		await commands.get("pager")!.handler("status", ctx);
		await waitFor(() => notes.find(note => note.includes("Devices connect to")));
	} finally {
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		delete process.env.PIED_PAGER_HOME;
	}
});
