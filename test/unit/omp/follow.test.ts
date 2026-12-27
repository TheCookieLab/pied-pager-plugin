import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import type { CheckResult, PlanInput } from "../../../core/delivery";
import { finishFor, Follower } from "../../../core/follow";
import type { WireFollow } from "../../../core/protocol";
import { modeOwner, readBash, readJob, trackFollow } from "../../../omp/follow";

describe("what Oh My Pi says about a check", () => {
	test.each([
		["a clean finish", { isError: false, details: {} }, { reading: "passed" }],
		["a non-zero exit", { isError: true, details: { exitCode: 1 }, content: [{ type: "text", text: "1 failed" }] }, { reading: "failed", code: 1, output: "1 failed" }],
		["a timeout", { isError: true, details: { timedOut: true } }, { reading: "timed_out" }],
		["output cut short", { isError: false, details: { outputIncomplete: true } }, { reading: "interrupted" }],
		["an error without an exit code", { isError: true, details: {} }, { reading: "interrupted" }],
		["a result it doesn't describe", { isError: false }, { reading: "interrupted" }],
		["a job that still runs", { isError: false, details: { async: { state: "running", jobId: "j1", type: "bash" } } }, { jobId: "j1" }],
		["a cancelled job", { isError: false, details: { async: { state: "cancelled", jobId: "j1" } } }, { reading: "interrupted" }],
	])("%s", (_name, result, reading) => {
		expect(readBash(result)).toEqual(reading as CheckResult);
	});

	test("a background job passes only by completing without a non-zero exit", () => {
		expect(readJob({ status: "completed" })).toEqual({ reading: "passed" });
		expect(readJob({ status: "completed", exitCode: 0 })).toEqual({ reading: "passed" });
		expect(readJob({ status: "failed", exitCode: 1, errorText: "1 failed" })).toEqual({ reading: "failed", code: 1, output: "1 failed" });
		expect(readJob({ status: "failed" })).toEqual({ reading: "interrupted" });
		expect(readJob({ status: "cancelled" })).toEqual({ reading: "interrupted" });
		expect(readJob(undefined)).toEqual({ reading: "interrupted" });
	});

	test("a goal, a loop or an unknown mode has the agent; plan mode doesn't", () => {
		const calm = { plan: { status: "active" }, vibe: { status: "inactive" }, precise: { status: "inactive" }, goal: { status: "inactive" }, loop: { status: "inactive" } };
		expect(modeOwner(calm)).toEqual({ active: false, any: false });
		expect(modeOwner({ ...calm, goal: { status: "active" } })).toEqual({ active: true, any: true });
		expect(modeOwner({ ...calm, loop: { status: "paused" } })).toEqual({ active: false, any: true });
		expect(modeOwner({ ...calm, swarm: { status: "active" } })).toEqual({ active: true, any: true });
		expect(modeOwner(undefined)).toEqual({ active: false, any: true });
	});
});

const TAKE_OUT = "Take out: It builds";
const ASK = { html: `<form><fieldset><legend>Go on?</legend><label><input type="radio" name="pick" value="a"> ${TAKE_OUT}</label><label><input type="radio" name="pick" value="b"> Keep it</label></fieldset></form>` };
const picked = { name: "pick", question: "Go on?", answer: TAKE_OUT };

/** The agent's events fed to the adapter by hand, with a real follower behind it. */
async function scripted() {
	const dir = fs.realpathSync(os.tmpdir());
	const world: { wire?: WireFollow } = {};
	const follower = new Follower({ session: { follow: () => world.wire, setFollow: wire => ((world.wire = wire), true) }, plus: () => true, snapshot: async () => ({ tree: "a", nested: false }), unsaved: async () => new Set(), pushed: async () => "c1" });
	let pending = false;
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const ctx = { hasUI: true, mode: "tui", cwd: dir, hasPendingMessages: () => pending, sessionModes: { getState: () => ({ goal: { status: "inactive" }, loop: { status: "inactive" } }) } };
	trackFollow({ on: (name: string, handler: never) => handlers.set(name, handler) } as never, { current: () => ({ follower }) } as never);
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
	await tool("bash", { command: "make" }, { isError: true, details: { exitCode: 2 } });
	await plan({ offer: [{ id: "build" }] });
	return {
		world, follower, plan, tool, fire,
		ask: (result: object) => tool("ask", ASK, result),
		stop: (continues = false) => {
			pending = continues;
			return fire("session_stop", {});
		},
		settle: async () => {
			await follower.settled({ aborted: false, continues: false });
			return { state: world.wire?.state, rows: world.wire?.outcomes?.map(({ state }) => state), alert: finishFor(world.wire, 0) };
		},
	};
}

describe("what Oh My Pi says about an answer", () => {
	test("a pick made for it takes the failure off", async () => {
		const { ask, plan, stop, settle } = await scripted();
		await ask({ details: { answers: [picked] } });
		await plan({ unchanged: true });
		expect(await stop()).toBeUndefined();
		expect(await settle()).toEqual({ state: "passed", rows: ["passed"], alert: "quiet" });
	});

	test.each<[string, object]>([
		["another option", { details: { answers: [{ ...picked, answer: "Keep it" }] } }],
		["the same words typed as something else", { details: { answers: [{ ...picked, answer: `Other: ${TAKE_OUT}` }] } }],
		["a deadline that submitted it", { details: { answers: [picked], timedOut: true } }],
		["a pick with a note on it", { details: { answers: [picked], notes: [{ name: "pick", option: TAKE_OUT, text: "only for now" }] } }],
		["a cancelled question", { isError: true, details: { answers: [picked] } }],
	])("%s keeps it", async (_name, result) => {
		const { ask, plan, settle } = await scripted();
		await ask(result);
		await plan({ unchanged: true });
		expect(await settle()).toEqual({ state: "failed", rows: ["passed", "failed"], alert: "neutral" });
	});

	test("another extension that carries on isn't doubled, and Stop stays quiet", async () => {
		const { stop, follower, settle } = await scripted();
		expect(await stop(true)).toBeUndefined();
		follower.stop(false);
		expect(await stop()).toBeUndefined();
		expect((await settle()).alert).toBe("quiet");
	});

	test("a denied action means it isn't sent back, and approving one takes nothing off", async () => {
		const { fire, stop, settle } = await scripted();
		await fire("tool_approval_resolved", { approved: true });
		await fire("tool_approval_resolved", { approved: false });
		expect(await stop()).toBeUndefined();
		expect(await settle()).toEqual({ state: "failed", rows: ["passed", "failed"], alert: "neutral" });
	});
});
