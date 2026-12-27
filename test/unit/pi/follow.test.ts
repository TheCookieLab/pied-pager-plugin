import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import type { PlanInput } from "../../../core/delivery";
import { finishFor, Follower } from "../../../core/follow";
import type { WireFollow } from "../../../core/protocol";
import { readBash, trackFollow } from "../../../pi/follow";

const text = (value: string) => [{ type: "text", text: value }];

describe("what Pi says about a check", () => {
	test.each([
		["a clean finish", false, "ok\nCommand exited with code 1 (quoted by a test)", "passed"],
		["a non-zero exit", true, "1 failed\n\nCommand exited with code 1", "failed"],
		["a timeout", true, "…\n\nCommand timed out after 30 seconds", "timed_out"],
		["an abort", true, "Command aborted", "interrupted"],
		["anything else", true, "Command exited with code 1\nblocked by an extension", "interrupted"],
	] as const)("%s", (_name, isError, output, reading) => {
		expect(readBash({ isError, content: text(output) })).toEqual(reading === "failed" ? { reading, code: 1, output } : { reading });
	});
});

const ASK = { questions: [{ id: "pick", question: "Go on?", options: [{ label: "Take out: It builds", value: "a" }, { label: "Keep it", value: "b" }] }] };

/** The agent's events fed to the adapter by hand, with a real follower behind it. */
async function scripted() {
	const dir = fs.realpathSync(os.tmpdir());
	const world: { wire?: WireFollow } = {};
	const follower = new Follower({ session: { follow: () => world.wire, setFollow: wire => ((world.wire = wire), true) }, plus: () => true, snapshot: async () => ({ tree: "a", nested: false }), unsaved: async () => new Set(), pushed: async () => "c1" });
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const ctx = { hasUI: true, mode: "tui", cwd: dir, hasPendingMessages: () => false };
	trackFollow({ on: (name: string, handler: never) => handlers.set(name, handler) } as never, () => ({ current: () => ({ follower }) }) as never);
	const fire = async (name: string, event: object) => handlers.get(name)!(event, ctx) as Promise<any>;
	let calls = 0;
	const tool = async (toolName: string, input: object, result: object) => {
		const toolCallId = `c${++calls}`;
		await fire("message_start", { message: { role: "assistant" } });
		await fire("tool_call", { toolName, toolCallId, input });
		await fire("tool_result", { toolName, toolCallId, input, isError: false, content: [], details: {}, ...result });
	};
	follower.start({ folder: dir, top: dir }, true);
	const plan = async (input: PlanInput) => {
		await fire("message_start", { message: { role: "assistant" } });
		return follower.plan(input, dir);
	};
	await plan({ outcomes: [{ id: "test", outcome: "Tests pass", check: "npm test" }, { id: "build", outcome: "It builds", check: "make" }] });
	await tool("bash", { command: "npm test" }, {});
	await tool("bash", { command: "make" }, { isError: true, content: [{ type: "text", text: "Command exited with code 2" }] });
	await plan({ offer: [{ id: "build" }] });
	return {
		world, follower, plan, tool, fire,
		ask: (result: object) => tool("ask", ASK, result),
		stop: (event: object = {}) => fire("agent_before_settle", { continue: false, entries: [], outcome: "completed", ...event }),
		settle: async () => {
			await follower.settled({ aborted: false, continues: false });
			return { state: world.wire?.state, rows: world.wire?.outcomes?.map(({ state }) => state), alert: finishFor(world.wire, 0) };
		},
	};
}

describe("what Pi says about an answer", () => {
	test("a pick made for it takes the failure off", async () => {
		const { ask, plan, stop, settle } = await scripted();
		await ask({ details: { answers: { pick: "a" } } });
		await plan({ unchanged: true });
		expect(await stop()).toBeUndefined();
		expect(await settle()).toEqual({ state: "passed", rows: ["passed"], alert: "quiet" });
	});

	test.each<[string, object]>([
		["another option", { details: { answers: { pick: "b" } } }],
		["the same words typed as something else", { details: { answers: { pick: "Take out: It builds" } } }],
		["a closed question", { details: { answers: {}, cancelled: true } }],
		["a failed call", { isError: true, details: { answers: { pick: "a" } } }],
	])("%s keeps it", async (_name, result) => {
		const { ask, plan, settle } = await scripted();
		await ask(result);
		await plan({ unchanged: true });
		expect(await settle()).toEqual({ state: "failed", rows: ["passed", "failed"], alert: "neutral" });
	});

	test("another extension that carries on isn't doubled, and Stop stays quiet", async () => {
		const { stop, follower, settle } = await scripted();
		expect(await stop({ continue: true })).toBeUndefined();
		follower.stop(false);
		expect(await stop()).toBeUndefined();
		expect((await settle()).alert).toBe("quiet");
	});
});
