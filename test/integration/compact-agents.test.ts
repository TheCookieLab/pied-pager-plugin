/**
 * Compacting a session end to end: real Oh My Pi and Pi processes over RPC, a scripted model that takes a
 * moment over a summary, and a paired iPhone that may prompt.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readAudit } from "../../core/prompts";
import { type Agent, Window } from "./agent-window";

/** Both agents keep the newest 20,000 tokens out of a summary; a test's conversation is far shorter. */
function keepLittle(temp: string, agent: Agent): void {
	const dir = path.join(temp, "agent");
	fs.mkdirSync(dir, { recursive: true });
	if (agent === "pi") fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 50 } }));
	else fs.writeFileSync(path.join(dir, "config.yml"), "compaction:\n  keepRecentTokens: 50\n  methodOrder: [soft]\n");
}

const compactable = { models: { omp: "compact-omp-model.ts", pi: "compact-pi-model.ts" }, settings: keepLittle };

async function talk(window: Window): Promise<string> {
	window.type("Hello");
	const { sessionId } = await window.rested("A long answer.");
	for (const words of ["Second question", "Third question"]) {
		const before = window.lines.length;
		window.type(words);
		await window.poll(() => (window.lines.slice(before).some(line => line.type === "agent_end") ? true : undefined));
	}
	await window.poll(async () => ((await window.session())?.state === "resting" ? true : undefined));
	return sessionId;
}

const compacted = (window: Window) =>
	window.poll(async () => {
		const session = await window.session();
		return session?.compaction ? session : undefined;
	});

describe.each(["omp", "pi"] as const)("compacting a real agent's session (%s)", agent => {
	test("a resting session compacts, reads compacting meanwhile, and keeps its turns", async () => {
		const window = await Window.start(agent, compactable);
		const id = await talk(window);
		const before = (await window.session())!;
		expect(before).toMatchObject({ state: "resting", turns: 3 });
		expect(before.compaction).toBeUndefined();
		const full = (await window.models(id)).context?.percent;
		expect(full).toBeGreaterThan(0);

		const receipt = await window.compact(id);
		expect(receipt).toMatchObject({ status: "compacting", sessionId: id });
		expect(await window.session()).toMatchObject({ state: "working", status: "compacting", turns: 3 });
		// One at a time.
		expect(await window.compact(id)).toEqual({ status: "rejected", sessionId: id, reason: "busy" });

		const after = await compacted(window);
		expect(after).toMatchObject({ state: "resting", status: "", turns: 3, stateSince: before.stateSince, compaction: { outcome: "compacted" } });
		expect(Date.parse(after.compaction!.at)).toBeGreaterThanOrEqual(Date.parse((receipt as { at: string }).at));
		expect(window.notices()).toContain("📟 Test iPhone is compacting this session.");
		expect(readAudit(window.state.home, 10).filter(entry => entry.kind === "compact").map(entry => entry.outcome)).toEqual(["compacted", "busy"]);
		// The conversation the phone reads is all still there, and the agent carries on from the summary.
		const { turns } = (await window.phone.call(window.baseUrl, "GET", `/v1/sessions/${encodeURIComponent(id)}/turns`)).body as { turns: unknown[] };
		expect(turns).toHaveLength(3);
		const fuller = (await window.models(id)).context;
		expect(fuller).toBeDefined();
		if (fuller?.percent !== undefined) expect(fuller.percent).toBeLessThanOrEqual(full!);
		const seen = window.lines.length;
		expect(await window.prompt(id, "Fourth question")).toMatchObject({ status: "started" });
		await window.poll(() => (window.lines.slice(seen).some(line => line.type === "agent_end") ? true : undefined));
		expect((await window.poll(async () => ((await window.session())?.state === "resting" ? await window.session() : undefined)))?.turns).toBe(4);
	}, 90_000);

	test("a working session refuses with busy, and nothing is cut short", async () => {
		const window = await Window.start(agent, compactable);
		const id = await talk(window);
		window.type("A slow one");
		await window.poll(async () => ((await window.session())?.state === "working" ? true : undefined));
		expect(await window.compact(id)).toEqual({ status: "rejected", sessionId: id, reason: "busy" });
		const session = await window.poll(async () => {
			const now = await window.session();
			return now?.state === "resting" ? now : undefined;
		});
		expect(session.turns).toBe(4);
		expect(session.compaction).toBeUndefined();
		expect(window.lines.some(line => line.type === "compaction_start" || line.type === "manual_compaction_start")).toBe(false);
	}, 90_000);

	test("a short session has nothing to compact, and says so at once", async () => {
		// The agent's own settings: the newest 20,000 tokens stay as they are.
		const window = await Window.start(agent, { models: compactable.models });
		window.type("Hello");
		const { sessionId: id } = await window.rested("A long answer.");
		expect(await window.compact(id)).toEqual({ status: "rejected", sessionId: id, reason: "nothing_to_compact" });
		expect(await window.session()).toMatchObject({ state: "resting", status: "" });
		expect((await window.session())?.compaction).toBeUndefined();
		expect(readAudit(window.state.home, 10).filter(entry => entry.kind === "compact").map(entry => entry.outcome)).toEqual(["nothing_to_compact"]);
	}, 90_000);

	test("a prompt sent while it compacts waits, then runs", async () => {
		const window = await Window.start(agent, compactable);
		const id = await talk(window);
		expect(await window.compact(id)).toMatchObject({ status: "compacting" });
		const seen = window.lines.length;
		expect(await window.prompt(id, "Fourth question")).toMatchObject({ status: "queued" });
		expect(await window.session()).toMatchObject({ status: "compacting", queued: 1 });
		const after = await compacted(window);
		expect(after.compaction).toMatchObject({ outcome: "compacted" });
		await window.poll(() => (window.lines.slice(seen).some(line => line.type === "agent_end") ? true : undefined));
		const rested = await window.poll(async () => {
			const now = await window.session();
			return now?.state === "resting" ? now : undefined;
		});
		expect(rested).toMatchObject({ turns: 4, queued: 0, status: "" });
	}, 90_000);

	test("holding Stop while it compacts cancels it", async () => {
		const window = await Window.start(agent, compactable);
		const id = await talk(window);
		expect(await window.compact(id)).toMatchObject({ status: "compacting" });
		expect(await window.halt(id)).toMatchObject({ status: "stopped" });
		const after = await compacted(window);
		expect(after).toMatchObject({ state: "resting", status: "", turns: 3, compaction: { outcome: "cancelled" } });
		expect(window.notices()).toContain("📟 Test iPhone stopped the compaction.");
		// Nothing was cut: it can still be compacted.
		expect(await window.compact(id)).toMatchObject({ status: "compacting" });
		expect((await window.poll(async () => {
			const now = await window.session();
			return now?.compaction?.outcome === "compacted" ? now : undefined;
		})).state).toBe("resting");
	}, 90_000);
});
