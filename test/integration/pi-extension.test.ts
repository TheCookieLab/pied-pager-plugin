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
	const entries = [
		{ type: "message", id: "u1", timestamp: "2026-12-15T10:00:00.000Z", message: { role: "user", content: "Tidy the README" } },
		{ type: "message", id: "a1", timestamp: "2026-12-15T10:01:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "Trimmed it. Old notes moved." }] } },
	];
	const ctx = { hasUI: true, mode: "tui", cwd: "/work/docs", sessionManager: { getSessionId: () => "s1", getBranch: () => entries }, modelRegistry: { getAvailable: () => [] }, ui: {
			notify: (text: string) => notes.push(text),
			setStatus() {},
			// In the terminal, /pager status shows above the editor until Esc.
			setWidget: (_key: string, content?: () => { render(): string[] }) => {
				if (content) notes.push(content().render().join("\n"));
			},
			onTerminalInput: () => () => {},
		},
	};
	const pi = {
		registerTool: (tool: { name: string }) => tools.push(tool),
		registerCommand: (name: string, command: never) => commands.set(name, command),
		on: (event: string, handler: never) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	};
	try {
		piedPager(pi as never);
		expect(tools.map(tool => tool.name)).toEqual(["ask", "follow_through"]);
		expect([...commands.keys()]).toEqual(["pager"]);
		expect([...handlers.keys()].sort()).toEqual([
			"agent_before_settle",
			"agent_end",
			"agent_settled",
			"agent_start",
			"before_agent_start",
			"message_start",
			"model_select",
			"session_info_changed",
			"session_shutdown",
			"session_start",
			"thinking_level_select",
			"tool_call",
			"tool_execution_end",
			"tool_execution_start",
			"tool_result",
		]);
		// Loading alone touches nothing on disk.
		expect(fs.readdirSync(home)).toEqual(["config.json"]);
		const emit = async (event: string, payload: unknown) => {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
		};
		await emit("session_start", { reason: "startup" });
		await commands.get("pager")!.handler("status", ctx);
		await waitFor(() => notes.find(note => note.includes("Reachable at")));
		// Run events reach the session tracker: a run, a tool, a settle, then the window closes.
		await waitFor(() => fs.existsSync(path.join(home, "sessions", "s1.json")));
		await emit("agent_start", {});
		await emit("tool_execution_start", { toolName: "bash", args: { command: "bun test" } });
		await emit("tool_execution_end", {});
		await emit("agent_settled", { aborted: false });
		await emit("session_shutdown", { reason: "quit" });
		const saved = JSON.parse(fs.readFileSync(path.join(home, "sessions", "s1.json"), "utf8"));
		expect(saved.session).toMatchObject({ sessionId: "s1", agent: "pi", project: "docs", title: "Tidy the README", state: "ended", summary: "Trimmed it." });
	} finally {
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		delete process.env.PIED_PAGER_HOME;
	}
});
