import { describe, expect, test } from "bun:test";
import { permissionPrompt, permissionQuestion } from "../../../core/permission";
import { PERMISSION_MAX_LINE_CHARS, PERMISSION_MAX_LINES, type PermissionChoice } from "../../../core/protocol";

const CHOICES: PermissionChoice[] = [
	{ id: "once", label: "Approve", role: "approve", lasting: false },
	{ id: "deny", label: "Deny", role: "deny", lasting: false },
];

describe("permission prompt", () => {
	test("keeps the terminal's heading and detail lines, with the reason said once", () => {
		const prompt = permissionPrompt({
			tool: "bash",
			text: "Allow tool: bash\nReason: writes outside the project\nCommand: rm -rf build\n  in /work/my-app",
			reason: "writes outside the project",
			choices: CHOICES,
		});
		expect(prompt).toEqual({
			tool: "bash",
			title: "Allow tool: bash",
			lines: ["Command: rm -rf build", "  in /work/my-app"],
			truncated: false,
			reason: "writes outside the project",
			choices: CHOICES,
		});
	});

	test("cuts a long prompt to what a small screen carries, and says so", () => {
		const many = permissionPrompt({ tool: "eval", text: ["Allow tool: eval", ...Array.from({ length: 90 }, (_, index) => `line ${index}`)].join("\n"), choices: CHOICES });
		expect(many.lines).toHaveLength(PERMISSION_MAX_LINES);
		expect(many.lines[0]).toBe("line 0");
		expect(many.truncated).toBe(true);

		const wide = permissionPrompt({ tool: "bash", text: `Allow tool: bash\nCommand: ${"x".repeat(2000)}`, choices: CHOICES });
		expect(wide.lines[0]).toHaveLength(PERMISSION_MAX_LINE_CHARS);
		expect(wide.lines[0]).toEndWith("…");
		expect(wide.truncated).toBe(true);

		const exact = permissionPrompt({ tool: "bash", text: `Allow tool: bash\n${"y".repeat(PERMISSION_MAX_LINE_CHARS)}`, choices: CHOICES });
		expect(exact.truncated).toBe(false);
	});

	test("strips terminal colours and control characters, and trims blank edges", () => {
		const prompt = permissionPrompt({
			tool: "bash",
			text: "\n\u001b[1mAllow tool: bash\u001b[0m\r\n\r\n\u001b[31mCommand:\u001b[0m\tls\u0007 \u202e-la\n\n",
			choices: [{ id: "once", label: "\u001b[32mApprove\u001b[0m", role: "approve", lasting: false }],
		});
		expect(prompt.title).toBe("Allow tool: bash");
		expect(prompt.lines).toEqual(["Command:  ls -la"]);
		expect(prompt.choices[0]!.label).toBe("Approve");
	});

	test("an empty prompt still says which tool asks", () => {
		expect(permissionPrompt({ tool: "write", text: "", choices: CHOICES })).toMatchObject({ title: "Allow tool: write", lines: [] });
	});
});

describe("permission question", () => {
	const prompt = permissionPrompt({ tool: "bash", text: "Allow tool: bash\nCommand: ls", choices: CHOICES });

	test("has no form, and takes only one of the prompt's choices", () => {
		const question = permissionQuestion(prompt);
		expect(question.schema).toEqual({ context: [], fields: [], cards: [] });
		expect(question.check({ choice: "once" })).toEqual({ ok: true, data: { choice: "once" } });
		// Anything beside the choice is dropped, so nothing else rides along to the agent.
		expect(question.check({ choice: "deny", note: "sure" })).toEqual({ ok: true, data: { choice: "deny" } });
		for (const raw of [{ choice: "session" }, { choice: "" }, { choice: ["once"] }, { approve: true }, ["once"], "once", null, 1]) {
			expect(question.check(raw)).toEqual({ ok: false, errors: { choice: "That isn't one of the prompt's choices" } });
		}
	});

	test("a different prompt is a different question", () => {
		const other = permissionPrompt({ tool: "bash", text: "Allow tool: bash\nCommand: ls -la", choices: CHOICES });
		expect(permissionQuestion(other).fingerprint).not.toBe(permissionQuestion(prompt).fingerprint);
		expect(permissionQuestion(prompt).fingerprint).toBe(permissionQuestion({ ...prompt }).fingerprint);
	});
});
