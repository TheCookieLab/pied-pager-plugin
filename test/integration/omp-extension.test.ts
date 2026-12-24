import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import piedPager from "../../omp/index";
import { freePort, tempHome, waitFor } from "../helpers";

test("the extension registers ask and /pager, and shuts down cleanly", async () => {
	const home = tempHome();
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ port: freePort(), listen: "loopback" }));
	process.env.PIED_PAGER_HOME = home;
	const tools: { name: string }[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const notes: string[] = [];
	const ctx = { hasUI: true, sessionManager: { getSessionId: () => "s1" }, ui: { notify: (text: string) => notes.push(text), setStatus() {}, setWidget() {} } };
	const pi = {
		pi: { settings: {} },
		typebox: { Type },
		registerTool: (tool: { name: string }) => tools.push(tool),
		registerCommand: (name: string, command: never) => commands.set(name, command),
		on: (event: string, handler: never) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	};
	try {
		piedPager(pi as never);
		expect(tools.map(tool => tool.name)).toEqual(["ask", "follow_through"]);
		expect([...commands.keys()]).toEqual(["pager"]);
		for (const event of ["session_start", "session_switch", "session_branch", "session_tree", "session_clear", "session_shutdown"]) {
			expect(handlers.has(event)).toBe(true);
		}
		await handlers.get("session_start")![0]!({}, ctx);
		await commands.get("pager")!.handler("status", ctx);
		await waitFor(() => notes.find(note => note.includes("Reachable at")));
	} finally {
		await handlers.get("session_shutdown")?.[0]?.({}, ctx);
		delete process.env.PIED_PAGER_HOME;
	}
});
