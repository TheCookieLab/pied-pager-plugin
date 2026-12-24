import { describe, expect, test } from "bun:test";
import type { CheckResult } from "../../../core/delivery";
import { modeOwner, readBash, readJob } from "../../../omp/follow";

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
