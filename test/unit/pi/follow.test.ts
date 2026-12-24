import { describe, expect, test } from "bun:test";
import { readBash } from "../../../pi/follow";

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
