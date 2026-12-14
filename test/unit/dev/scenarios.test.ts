import { describe, expect, test } from "bun:test";
import { judge } from "../../../dev/runner";
import { ADHOC_MAX_OPTIONS, adHocScenario, mismatch, pickScenarios, SCENARIOS, splitArgs } from "../../../dev/scenarios";

describe("end-to-end scenarios", () => {
	test("every scenario builds a question its own sample answer passes", async () => {
		for (const scenario of SCENARIOS) {
			const question = await scenario.question();
			expect(question.schema.fields.length + question.schema.cards.length).toBeGreaterThan(0);
			// Tester instructions live in the question, so whoever holds the device knows what to do.
			expect(JSON.stringify(question.schema)).toContain("🧪 Tester:");
			if (!scenario.sample) {
				expect(scenario.expect.kind).toBe("closed");
				continue;
			}
			const revise = scenario.steps?.find(step => step.action === "revise");
			const answered = revise && "question" in revise ? await revise.question() : question;
			const checked = answered.check(scenario.sample);
			expect(checked.ok).toBe(true);
			if (!checked.ok) continue;
			const outcome = { kind: "answered", data: checked.data, deviceName: "Phone", revision: revise ? 2 : 1 } as const;
			expect(judge(scenario, outcome)).toEqual({ passed: true, notes: [] });
		}
	});

	test("ids are unique and picking is strict", () => {
		expect(new Set(SCENARIOS.map(s => s.id)).size).toBe(SCENARIOS.length);
		expect(pickScenarios([])).toHaveLength(SCENARIOS.length);
		expect(pickScenarios(["all"])).toHaveLength(SCENARIOS.length);
		expect(pickScenarios(["typed", "pick"]).map(s => s.id)).toEqual(["typed", "pick"]);
		expect(() => pickScenarios(["nope"])).toThrow('No scenario called "nope"');
	});

	test("a wrong answer fails with a reason a tester can act on", () => {
		const pick = SCENARIOS.find(s => s.id === "pick")!;
		expect(judge(pick, { kind: "answered", data: { db: "Postgres" }, deviceName: "Phone", revision: 1 })).toEqual({
			passed: false,
			notes: ['db: wanted "SQLite", got "Postgres"'],
		});
		const cancel = SCENARIOS.find(s => s.id === "cancel")!;
		expect(judge(cancel, { kind: "answered", data: { x: "Yes" }, deviceName: "Phone", revision: 1 }).passed).toBe(false);
		expect(judge(cancel, { kind: "closed", state: "cancelled" }).passed).toBe(true);
		expect(judge(pick, { kind: "timed_out" }).passed).toBe(false);
	});

	test("matchers", () => {
		expect(mismatch({ includes: "piper" }, "Pied PIPER")).toBeUndefined();
		expect(mismatch({ otherThan: ["3000"] }, "3000")).toContain("typed answer");
		expect(mismatch({ equals: ["a", "b"] }, ["b", "a"])).toBeUndefined();
		expect(mismatch({ equals: ["a", "b"] }, ["a"])).toContain("wanted");
		expect(mismatch({ any: true }, undefined)).toBe("got no answer");
	});
});

describe("ad-hoc asks", () => {
	test("split like a shell, curly quotes included", () => {
		expect(splitArgs(`ask "Which db?" 'a*, b' “Why?” plain`)).toEqual(["ask", "Which db?", "a*, b", "Why?", "plain"]);
	});

	test("a star marks the pick; several stars make it pick-several; no options means typed", async () => {
		const scenario = adHocScenario(["Which database?", "Postgres*,SQLite", "Which tests?", "Unit*,UI*,Snapshot", "Anything else?"]);
		const question = await scenario.question();
		const [db, tests, note] = question.schema.fields;
		expect(db).toMatchObject({ kind: "choice", multi: false, question: "Which database?" });
		expect(tests).toMatchObject({ kind: "choice", multi: true });
		expect(note).toMatchObject({ kind: "text" });
		expect(db!.kind === "choice" && db!.options.map(o => o.label)).toEqual(["Postgres", "SQLite"]);
		expect(scenario.expect).toEqual({ kind: "answer", fields: { q1: { equals: "Postgres" }, q2: { equals: ["Unit", "UI"] }, q3: { any: true } } });
		expect(question.check(scenario.sample).ok).toBe(true);
	});

	test("refuses what it can't ask, and stays small", () => {
		expect(() => adHocScenario([])).toThrow("Give a question");
		expect(() => adHocScenario(["a*,b"])).toThrow("no question before it");
		expect(() => adHocScenario(["Q?", "only*"])).toThrow("at least two options");
		const many = Array.from({ length: ADHOC_MAX_OPTIONS + 1 }, (_, i) => `o${i}`).join(",");
		expect(() => adHocScenario(["Q?", many])).toThrow("the most a debug ask takes");
		expect(() => adHocScenario(Array.from({ length: 9 }, (_, i) => `Q${i}?`))).toThrow("split it up");
	});
});
