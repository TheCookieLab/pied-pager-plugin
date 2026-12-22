import { describe, expect, test } from "bun:test";
import { modeOwner, readBash, readJob } from "../../../omp/follow";

describe("what Oh My Pi says about a check", () => {
	test.each([
		["a clean finish", { isError: false, details: {} }, "passed"],
		["a non-zero exit", { isError: true, details: { exitCode: 1 } }, "failed"],
		["a timeout", { isError: true, details: { timedOut: true } }, "timed_out"],
		["output cut short", { isError: false, details: { outputIncomplete: true } }, "interrupted"],
		["an error without an exit code", { isError: true, details: {} }, "interrupted"],
		["a result it doesn't describe", { isError: false }, "interrupted"],
		["a job that still runs", { isError: false, details: { async: { state: "running", jobId: "j1", type: "bash" } } }, { jobId: "j1" }],
		["a cancelled job", { isError: false, details: { async: { state: "cancelled", jobId: "j1" } } }, "interrupted"],
	])("%s", (_name, result, reading) => {
		expect(readBash(result)).toEqual(reading as never);
	});

	test("a background job passes only by completing without a non-zero exit", () => {
		expect(readJob({ status: "completed" })).toBe("passed");
		expect(readJob({ status: "completed", exitCode: 0 })).toBe("passed");
		expect(readJob({ status: "failed", exitCode: 1 })).toBe("failed");
		expect(readJob({ status: "failed" })).toBe("interrupted");
		expect(readJob({ status: "cancelled" })).toBe("interrupted");
		expect(readJob(undefined)).toBe("interrupted");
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
