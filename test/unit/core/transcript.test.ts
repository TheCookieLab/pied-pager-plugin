import { describe, expect, test } from "bun:test";
import { activityOf, buildDigest, cleanSummary, fallbackSummary, type TranscriptEntry, turnsOf, turnsPage, wholeTurn } from "../../../core/transcript";

let clock = Date.parse("2026-12-15T10:00:00Z");
function entry(id: string, role: string, content: unknown, extra: Record<string, unknown> = {}): TranscriptEntry {
	clock += 1000;
	return { type: "message", id, timestamp: new Date(clock).toISOString(), message: { role, content, ...extra } };
}

const SESSION: TranscriptEntry[] = [
	{ type: "model_change", id: "m0" },
	entry("u1", "user", "Add a rate limiter to the relay"),
	entry("a1", "assistant", [
		{ type: "thinking", thinking: "secret plan" },
		{ type: "text", text: "Looking at the relay." },
		{ type: "toolCall", id: "c1", name: "read", arguments: { path: "relay/src/index.ts" } },
	]),
	entry("r1", "toolResult", [{ type: "text", text: "TOOL OUTPUT MUST NOT LEAK" }]),
	entry("a2", "assistant", [
		{ type: "toolCall", id: "c2", name: "edit", arguments: { path: "relay/src/limit.ts" } },
		{ type: "toolCall", id: "c3", name: "write", arguments: { path: "relay/src/limit.test.ts" } },
		{ type: "toolCall", id: "c4", name: "edit", arguments: { path: "relay/src/limit.ts" } },
	]),
	entry("a3", "assistant", [{ type: "text", text: "Added the limiter. Two tests still fail on the body cap." }]),
	entry("u2", "user", [{ type: "text", text: "Fix the body cap" }, { type: "image" }]),
	entry("s2", "user", "continue", { synthetic: true }),
	entry("a4", "assistant", [{ type: "text", text: "Fixed: bodies over 64 KB now get a 413." }]),
];

describe("turns", () => {
	test("groups a branch into prompts and what came of them", () => {
		const turns = turnsOf(SESSION);
		expect(turns).toHaveLength(2);
		expect(turns[0]).toMatchObject({
			id: "u1",
			prompt: "Add a rate limiter to the relay",
			reply: "Added the limiter. Two tests still fail on the body cap.",
			tools: ["read", "edit", "write", "edit"],
			files: ["relay/src/limit.ts", "relay/src/limit.test.ts"],
			lastId: "a3",
		});
		// A synthetic continue stays inside the turn it continues; images show as a word.
		expect(turns[1]).toMatchObject({ id: "u2", prompt: "Fix the body cap\n[image]", reply: "Fixed: bodies over 64 KB now get a 413.", lastId: "a4" });
	});

	test("a skill or a collab guest starts a turn, without the skill's own text", () => {
		const custom = (id: string, customType: string, attribution: string, content: unknown, details?: unknown): TranscriptEntry => ({ type: "custom_message", id, timestamp: "2026-12-22T13:19:03.535Z", customType, attribution, content, details });
		const turns = turnsOf([
			custom("n1", "tool-command-mount-notice", "agent", "NOT A PROMPT"),
			custom("k1", "skill-prompt", "user", "SKILL BODY", { name: "receipts", args: "just gmail", prompt: "/skill:receipts just gmail" }),
			custom("n2", "another-extension", "user", "NOT A PROMPT"),
			entry("a1", "assistant", [{ type: "text", text: "Checked them." }]),
			custom("k2", "skill-prompt", "agent", "NOT A PROMPT", { name: "autoloaded" }),
			// Older Oh My Pi versions didn't save the prompt as typed.
			custom("k3", "skill-prompt", "user", [{ type: "text", text: "SKILL BODY" }, { type: "image" }], { name: "receipts", args: "again" }),
			custom("g1", "collab-prompt", "user", "And the refunds?", { from: "Sam" }),
			entry("p1", "user", '<skill name="tidy" location="/x/SKILL.md">\nSKILL BODY\n</skill>\n\nthe docs'),
			entry("p2", "user", '<skill name="tidy" location="/x/SKILL.md">\nSKILL BODY\n</skill>'),
		]);
		expect(turns.map(turn => [turn.id, turn.prompt])).toEqual([
			["k1", "/skill:receipts just gmail"],
			["k3", "/skill:receipts again\n[image]"],
			["g1", "And the refunds?"],
			["p1", "/skill:tidy the docs"],
			["p2", "/skill:tidy"],
		]);
		expect(turns[0]).toMatchObject({ reply: "Checked them.", startedAt: "2026-12-22T13:19:03.535Z", lastId: "a1" });
	});

	test("pages newest first and trims long text", () => {
		const many: TranscriptEntry[] = [];
		for (let index = 0; index < 23; index++) {
			many.push(entry(`u${index}`, "user", index === 22 ? "x".repeat(3000) : `prompt ${index}`));
			many.push(entry(`a${index}`, "assistant", [{ type: "text", text: `reply ${index}` }]));
		}
		const turns = turnsOf(many);
		const first = turnsPage(turns);
		expect(first.turns.map(turn => turn.turnId)).toEqual(["u22", "u21", "u20", "u19", "u18", "u17", "u16", "u15", "u14", "u13"]);
		expect(first.more).toBe(true);
		expect(first.turns[0]!.prompt).toHaveLength(2000);
		expect(first.turns[0]!.truncated).toBe(true);
		expect(first.turns[0]!.from).toEqual({ kind: "local" });
		const last = turnsPage(turns, "u3");
		expect(last.turns.map(turn => turn.turnId)).toEqual(["u2", "u1", "u0"]);
		expect(last.more).toBe(false);
	});

	test("a turn asked for by itself comes whole, and is cut only past 64,000 characters", () => {
		const reply = `## Plan\n\n${"A long answer with `code` in it. ".repeat(400)}`;
		const turns = turnsOf([
			entry("u1", "user", "p".repeat(3000)),
			entry("a1", "assistant", [{ type: "text", text: reply }]),
			entry("u2", "user", "And the rest?"),
			entry("a2", "assistant", [{ type: "text", text: "r".repeat(70_000) }]),
		]);
		// The page cuts both; the turn by itself has every character.
		expect(turnsPage(turns).turns[1]).toMatchObject({ turnId: "u1", truncated: true });
		expect(turnsPage(turns).turns[1]!.reply).toHaveLength(4000);
		const whole = wholeTurn(turns, "u1", () => ({ kind: "device", deviceName: "iPhone" }))!;
		expect(whole).toMatchObject({ turnId: "u1", prompt: "p".repeat(3000), reply: reply.trim(), truncated: false, from: { kind: "device", deviceName: "iPhone" } });
		// Even a whole turn has a ceiling, and says when it hit it.
		const huge = wholeTurn(turns, "u2")!;
		expect(huge.reply).toHaveLength(64_000);
		expect(huge.reply.endsWith("…")).toBe(true);
		expect(huge).toMatchObject({ prompt: "And the rest?", truncated: true, from: { kind: "local" } });
		expect(wholeTurn(turns, "nope")).toBeUndefined();
	});
});

describe("summaries", () => {
	test("the digest holds prompts, replies and names, never tool output or thinking", () => {
		const digest = buildDigest({ title: "Relay rate limits", turns: turnsOf(SESSION), previousSummary: "Earlier words." });
		expect(digest).toStartWith("<session>\n");
		expect(digest).toContain("Recent prompt 2: Fix the body cap [image]");
		expect(digest).toContain("Previous summary: Earlier words.");
		expect(digest).toContain("Agent's last reply: Fixed: bodies over 64 KB now get a 413.");
		expect(digest).not.toContain("TOOL OUTPUT");
		expect(digest).not.toContain("secret plan");
		expect(digest.length).toBeLessThan(9000);
	});

	test("model replies become one plain paragraph of at most 200 characters", () => {
		expect(cleanSummary('"**Added** the limiter.\n\nNext: fix `body` cap."')).toBe("Added the limiter. Next: fix body cap.");
		const long = `${"Sentence one is here. ".repeat(12)}`;
		const cleaned = cleanSummary(long);
		expect(cleaned.length).toBeLessThanOrEqual(200);
		expect(cleaned).toEndWith(".");
		expect(cleanSummary("<b>Hi</b> there")).toBe("Hi there");
	});

	test("without a model, the first sentence of the last reply stands in", () => {
		expect(fallbackSummary(turnsOf(SESSION))).toBe("Fixed: bodies over 64 KB now get a 413.");
		expect(fallbackSummary([])).toBe("");
	});
});

describe("status words", () => {
	test("name the kind of work, never the command", () => {
		expect(activityOf("bash", { command: "bun test test/unit" })).toBe("running tests");
		expect(activityOf("bash", { command: "rm -rf /tmp/secret-thing" })).toBe("running a command");
		expect(activityOf("bash", { command: "git push" })).toBe("using git");
		expect(activityOf("edit", { path: "a.ts" })).toBe("editing files");
		expect(activityOf("grep", {})).toBe("reading code");
		expect(activityOf("web_search", {})).toBe("looking things up");
		expect(activityOf("task", {})).toBe("working with helpers");
		expect(activityOf("my_custom_tool", {})).toBe("using my custom tool");
	});
});
