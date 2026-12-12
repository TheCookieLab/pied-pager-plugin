import { describe, expect, test } from "bun:test";
import { answerResult, argumentsProblem, buildQuestion } from "../../../pi/questions";
import { ARGS } from "./fixtures";


describe("Pi questions", () => {
	test("map onto the wire form devices already show", () => {
		const question = buildQuestion(ARGS);
		expect(question.schema.context).toEqual(["Storage"]);
		expect(question.schema.cards).toEqual([]);
		expect(question.schema.fields[0]).toEqual({
			kind: "choice",
			name: "db",
			question: "Which database?",
			context: "Both work.\n\n• Postgres: Scales later",
			multi: false,
			select: false,
			other: true,
			required: true,
			options: [
				{ value: "postgres", label: "Postgres", checked: true, disabled: false },
				{ value: "sqlite", label: "SQLite", checked: false, disabled: false },
			],
		});
		expect(question.schema.fields[1]).toMatchObject({ kind: "choice", multi: true, other: false, required: false });
		expect(question.schema.fields[1]!.kind === "choice" && question.schema.fields[1]!.options.map(o => o.value)).toEqual(["Backups", "Metrics"]);
		expect(question.schema.fields[2]).toMatchObject({ kind: "text", name: "name", placeholder: "app_db", required: true, multiline: false });
		expect(question.defaults).toEqual({ db: "postgres", extras: [] });
		expect(question.fingerprint).toBe(buildQuestion(structuredClone(ARGS)).fingerprint);
		expect(question.fingerprint).not.toBe(buildQuestion({ questions: [ARGS.questions[2]!] }).fingerprint);
	});

	test("a recommendation may name an option's label, and must name an offered one", () => {
		const byLabel = buildQuestion({ questions: [{ ...ARGS.questions[0]!, recommended: "SQLite" }] });
		expect(byLabel.defaults).toEqual({ db: "sqlite" });
		const unknown = buildQuestion({ questions: [{ ...ARGS.questions[0]!, recommended: "mongo" }] });
		expect(unknown.defaults).toEqual({});
	});

	test("check answers the way the terminal constrains them", () => {
		const question = buildQuestion(ARGS);
		expect(question.check({ db: "sqlite", extras: ["Metrics"], name: " shop " })).toEqual({
			ok: true,
			data: { db: "sqlite", extras: ["Metrics"], name: "shop" },
		});
		// A typed "something else" stands in for an option where allowed.
		expect(question.check({ db: "DuckDB", name: "x" })).toEqual({ ok: true, data: { db: "DuckDB", extras: [], name: "x" } });
		const bad = question.check({ db: ["sqlite"], extras: ["Logs"], name: "", stray: 1 });
		expect(bad).toEqual({
			ok: false,
			errors: {
				db: "Pick one of the options.",
				extras: "That isn't one of the options. Pick from the list.",
				name: "This one needs an answer.",
				stray: "This question isn't part of the ask any more.",
			},
		});
		expect(question.check([]).ok).toBe(false);
	});

	test("explain arguments that can't be asked", () => {
		expect(argumentsProblem(ARGS)).toBeUndefined();
		expect(argumentsProblem({ questions: [] })).toContain("at least one");
		expect(argumentsProblem({ questions: [{ id: "a", question: "A?" }, { id: "a", question: "B?" }] })).toContain("unique");
		expect(argumentsProblem({ questions: [{ id: "a", question: "A?", options: [] }] })).toContain("empty options");
		expect(argumentsProblem({ questions: [{ id: "a", question: "A?", options: [{ label: "X" }, { label: "X" }] }] })).toContain("twice");
	});

	test("return answers in Oh My Pi's shape", () => {
		expect(answerResult({ db: "sqlite" }, "Watch")).toEqual({
			content: [{ type: "text", text: `User answers:\n${JSON.stringify({ db: "sqlite" }, null, 2)}` }],
			details: { answers: { db: "sqlite" }, piedPager: { deviceName: "Watch" } },
		});
	});
});
