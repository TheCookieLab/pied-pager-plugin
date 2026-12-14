/**
 * The end-to-end suite's questions. Each scenario is one `ask` as an agent would make it, the answer the
 * tester should give on the phone or watch (spelled out in the question itself, so whoever holds the
 * device knows what to do), and what has to come back to the agent for it to pass.
 *
 * Dev-only: `dev/` is left out of the npm package (see package.json `files`).
 */
import type { FormData, FormValue } from "../core/protocol";
import type { Question } from "../core/question";
import { type AskArgs, argumentsProblem, buildQuestion } from "../pi/questions";

/** What one answered field must hold. */
export type Matcher =
	| { equals: FormValue }
	/** Text containing this, ignoring case (dictation won't type an exact string). */
	| { includes: string }
	/** A typed "Other" answer: text that isn't one of these option values. */
	| { otherThan: string[] }
	/** Anything the question accepts. */
	| { any: true };

/** Something the computer does while the question is open, `afterMs` after it opened. */
export type Step =
	/** The agent re-asks a changed question: same request, next revision. Devices must follow. */
	| { afterMs: number; action: "revise"; question: () => Promise<Question> }
	/** The agent gives up (the user pressed Esc, or the turn was interrupted). */
	| { afterMs: number; action: "cancel" }
	/** Someone answered at the terminal first. */
	| { afterMs: number; action: "local" }
	/** The terminal's answer window ran out and it submitted by itself. */
	| { afterMs: number; action: "expire" };

export type Expectation =
	/** A device answers; every listed field must match. `revision` is the revision it must answer. */
	| { kind: "answer"; fields: Record<string, Matcher>; revision?: number }
	/** No device answer: the request must close the way `steps` close it. */
	| { kind: "closed" };

export interface Scenario {
	id: string;
	/** One line for the menu. */
	title: string;
	/** Oh My Pi only (needs its form parser); skipped where it isn't installed. */
	ompOnly?: boolean;
	question(): Promise<Question>;
	expect: Expectation;
	steps?: Step[];
	/** Seconds the terminal dialog would wait before submitting by itself (sets `expiresAt`). */
	answerWindowSeconds?: number;
	/** What a simulated device sends to pass, for the automatic run. Absent: it doesn't answer. */
	sample?: FormData;
}

const TESTER = "🧪 Tester:";

function pi(args: AskArgs): () => Promise<Question> {
	const problem = argumentsProblem(args);
	if (problem) throw new Error(problem);
	return async () => buildQuestion(args);
}

async function omp(html: string): Promise<Question> {
	const { parseAsk } = await import("../omp/form");
	const parsed = parseAsk(html);
	if (!parsed) throw new Error("That form has nothing to answer.");
	return parsed;
}

const LONG_CONTEXT = [
	"I traced the flaky test to a race between the cache warmer and the request handler:",
	"",
	"```ts",
	"export async function warm(cache: Cache) {",
	"  for (const key of await cache.keys()) {",
	"    await cache.refresh(key); // runs while handlers read",
	"  }",
	"}",
	"```",
	"",
	"Three ways out, each with a cost. Reading this on a watch should still be comfortable.",
].join("\n");

export const SCENARIOS: Scenario[] = [
	{
		id: "pick",
		title: "One choice, with a Recommended option you don't take",
		question: pi({
			title: "Debug: single choice",
			questions: [
				{
					id: "db",
					question: "Which database should the prototype use?",
					context: `${TESTER} pick SQLite, not the Recommended one.`,
					options: [{ label: "Postgres" }, { label: "SQLite" }, { label: "MySQL" }],
					recommended: "Postgres",
					other: false,
				},
			],
		}),
		expect: { kind: "answer", fields: { db: { equals: "SQLite" } } },
		sample: { db: "SQLite" },
	},
	{
		id: "multi",
		title: "Pick several",
		question: pi({
			questions: [
				{
					id: "platforms",
					question: "Which platforms should the release support?",
					context: `${TESTER} pick exactly macOS and Linux.`,
					options: [{ label: "macOS" }, { label: "Linux" }, { label: "Windows" }, { label: "FreeBSD" }],
					multi: true,
					recommended: ["macOS"],
					other: false,
				},
			],
		}),
		expect: { kind: "answer", fields: { platforms: { equals: ["macOS", "Linux"] } } },
		sample: { platforms: ["macOS", "Linux"] },
	},
	{
		id: "typed",
		title: "A typed answer (try the mic, or Speak on the watch)",
		question: pi({
			questions: [
				{
					id: "name",
					question: "What should the new branch be called?",
					context: `${TESTER} say or type something with the word "piper" in it.`,
					placeholder: "e.g. piper-fix",
				},
			],
		}),
		expect: { kind: "answer", fields: { name: { includes: "piper" } } },
		sample: { name: "Pied piper fix" },
	},
	{
		id: "other",
		title: "Type your own answer instead of an option",
		question: pi({
			questions: [
				{
					id: "port",
					question: "Which port should the dev server use?",
					context: `${TESTER} skip the options and type your own: 4242.`,
					options: [{ label: "3000" }, { label: "8080" }],
					recommended: "3000",
				},
			],
		}),
		expect: { kind: "answer", fields: { port: { otherThan: ["3000", "8080"] } } },
		sample: { port: "4242" },
	},
	{
		id: "form",
		title: "Three questions in one ask",
		question: pi({
			title: "Debug: a whole form",
			questions: [
				{ id: "lang", question: "Language?", context: `${TESTER} answer all three: Swift, both tests, then "ok".`, options: [{ label: "Swift" }, { label: "Kotlin" }], other: false },
				{ id: "tests", question: "Which tests?", options: [{ label: "Unit" }, { label: "UI" }], multi: true, other: false },
				{ id: "note", question: "Anything else?" },
			],
		}),
		expect: { kind: "answer", fields: { lang: { equals: "Swift" }, tests: { equals: ["Unit", "UI"] }, note: { includes: "ok" } } },
		sample: { lang: "Swift", tests: ["Unit", "UI"], note: "ok" },
	},
	{
		id: "long",
		title: "Long context with code, and many options",
		question: pi({
			questions: [
				{
					id: "fix",
					question: "How should I fix the race?",
					context: `${LONG_CONTEXT}\n\n${TESTER} scroll to the end and pick "Lock the cache".`,
					options: [
						{ label: "Lock the cache", description: "Simple; handlers wait up to 40 ms during a warm." },
						{ label: "Copy on write", description: "No waiting; doubles memory while warming." },
						{ label: "Warm at startup only", description: "No race; stale data until restart." },
						{ label: "Skip the warmer", description: "Slower first requests." },
						{ label: "Retry in the test", description: "Hides the bug." },
						{ label: "Leave it", description: "The test stays flaky." },
					],
					recommended: "Copy on write",
					other: false,
				},
			],
		}),
		expect: { kind: "answer", fields: { fix: { equals: "Lock the cache" } } },
		sample: { fix: "Lock the cache" },
	},
	{
		id: "cards",
		title: "Swipe cards (Oh My Pi)",
		ompOnly: true,
		question: () =>
			omp(`<form>
<p>Debug: swipe cards. ${TESTER} keep the first, drop the second, skip the third.</p>
<booldeck yes="Keep" no="Drop">
<card name="readme"><p>Keep the README change?</p></card>
<card name="lockfile"><p>Keep the lockfile churn?</p></card>
<card name="rename"><p>Keep the variable rename?</p></card>
</booldeck>
</form>`),
		expect: { kind: "answer", fields: { readme: { equals: true }, lockfile: { equals: false } } },
		sample: { readme: true, lockfile: false },
	},
	{
		id: "revise",
		title: "The agent changes its question while it's open",
		question: pi({
			questions: [{ id: "plan", question: "Ship it now?", context: `${TESTER} wait. This question changes in 20 seconds.`, options: [{ label: "Yes" }, { label: "No" }], other: false }],
		}),
		steps: [
			{
				afterMs: 20_000,
				action: "revise",
				question: pi({
					questions: [
						{
							id: "plan",
							question: "Ship it now, or after the fix lands?",
							context: `${TESTER} this is the new version. Pick "After the fix".`,
							options: [{ label: "Now" }, { label: "After the fix" }],
							other: false,
						},
					],
				}),
			},
		],
		expect: { kind: "answer", revision: 2, fields: { plan: { equals: "After the fix" } } },
		sample: { plan: "After the fix" },
	},
	{
		id: "cancel",
		title: "The agent gives up before you answer",
		question: pi({
			questions: [{ id: "x", question: "Delete the build folder?", context: `${TESTER} don't answer. It closes by itself in 20 seconds.`, options: [{ label: "Yes" }, { label: "No" }], other: false }],
		}),
		steps: [{ afterMs: 20_000, action: "cancel" }],
		expect: { kind: "closed" },
	},
	{
		id: "local",
		title: "Answered at the computer first",
		question: pi({
			questions: [{ id: "x", question: "Run the migrations?", context: `${TESTER} don't answer. The computer answers it in 20 seconds.`, options: [{ label: "Yes" }, { label: "No" }], other: false }],
		}),
		steps: [{ afterMs: 20_000, action: "local" }],
		expect: { kind: "closed" },
	},
	{
		id: "expire",
		title: "The answer window runs out (countdown)",
		answerWindowSeconds: 45,
		question: pi({
			questions: [{ id: "x", question: "Keep the old API around?", context: `${TESTER} don't answer. Watch the countdown; it runs out in 45 seconds.`, options: [{ label: "Yes" }, { label: "No" }], other: false }],
		}),
		steps: [{ afterMs: 45_000, action: "expire" }],
		expect: { kind: "closed" },
	},
];

/** The scenarios a run with these ids (or "all", or nothing) means. Unknown ids throw, naming the known ones. */
export function pickScenarios(ids: readonly string[], catalog: readonly Scenario[] = SCENARIOS): Scenario[] {
	if (ids.length === 0 || ids.includes("all")) return [...catalog];
	const unknown = ids.filter(id => !catalog.some(scenario => scenario.id === id));
	if (unknown.length > 0) throw new Error(`No scenario called ${unknown.map(id => `"${id}"`).join(", ")}. Try: ${catalog.map(s => s.id).join(", ")}.`);
	return ids.map(id => catalog.find(scenario => scenario.id === id)!);
}

/** At most this many questions in one ad-hoc ask, and options per question: it's a test, not a load generator. */
export const ADHOC_MAX_QUESTIONS = 8;
export const ADHOC_MAX_OPTIONS = 12;

/** Splits like a shell would: spaces separate, "double" or 'single' (or curly) quotes group. */
export function splitArgs(text: string): string[] {
	const args: string[] = [];
	const pattern = /"([^"]*)"|'([^']*)'|“([^”]*)”|‘([^’]*)’|(\S+)/g;
	for (const match of text.matchAll(pattern)) args.push(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "");
	return args;
}

/**
 * `/pager debug ask "Question?" "a*,b,c" "Another?"`: each question, optionally followed by its options.
 * Options are comma-separated; star the one you'll pick (star several for a pick-several question).
 * A question with no options takes a typed answer, and anything typed passes.
 */
export function adHocScenario(args: readonly string[]): Scenario {
	const questions: AskArgs["questions"] = [];
	const fields: Record<string, Matcher> = {};
	const sample: FormData = {};
	const isOptions = (arg: string) => arg.includes(",") || arg.includes("*");
	for (let i = 0; i < args.length; i++) {
		const text = args[i]!.trim();
		if (!text) continue;
		if (isOptions(text)) throw new Error(`"${text}" looks like options, but there's no question before it. Put the question first, in quotes.`);
		const id = `q${questions.length + 1}`;
		const next = args[i + 1];
		if (next !== undefined && isOptions(next)) {
			i++;
			const raw = next.split(",").map(option => option.trim()).filter(Boolean);
			if (raw.length < 2) throw new Error(`"${text}" needs at least two options.`);
			if (raw.length > ADHOC_MAX_OPTIONS) throw new Error(`"${text}" has ${raw.length} options; ${ADHOC_MAX_OPTIONS} is the most a debug ask takes.`);
			const labels = raw.map(option => option.replace(/\*+$/, "").trim());
			const starred = labels.filter((_, index) => raw[index]!.endsWith("*"));
			const multi = starred.length > 1;
			questions.push({
				id,
				question: text,
				context: starred.length > 0 ? `${TESTER} pick ${starred.join(" and ")}.` : undefined,
				options: labels.map(label => ({ label })),
				multi,
				other: false,
			});
			fields[id] = starred.length === 0 ? { any: true } : { equals: multi ? starred : starred[0]! };
			sample[id] = multi ? starred : (starred[0] ?? labels[0]!);
		} else {
			questions.push({ id, question: text });
			fields[id] = { any: true };
			sample[id] = "typed on the simulated device";
		}
		if (questions.length > ADHOC_MAX_QUESTIONS) throw new Error(`That's more than ${ADHOC_MAX_QUESTIONS} questions; split it up.`);
	}
	if (questions.length === 0) throw new Error('Give a question, e.g. /pager debug ask "Which database?" "Postgres*,SQLite"');
	return {
		id: "ask",
		title: "Your own question",
		question: pi({ title: questions.length > 1 ? "Debug: your questions" : undefined, questions }),
		expect: { kind: "answer", fields },
		sample,
	};
}

/** Why `value` fails `matcher`, or undefined when it passes. */
export function mismatch(matcher: Matcher, value: FormValue | undefined): string | undefined {
	const shown = value === undefined ? "nothing" : JSON.stringify(value);
	if ("any" in matcher) return value === undefined ? "got no answer" : undefined;
	if ("includes" in matcher) {
		return typeof value === "string" && value.toLowerCase().includes(matcher.includes.toLowerCase()) ? undefined : `wanted text with "${matcher.includes}", got ${shown}`;
	}
	if ("otherThan" in matcher) {
		return typeof value === "string" && value.trim() !== "" && !matcher.otherThan.includes(value) ? undefined : `wanted a typed answer, got ${shown}`;
	}
	const want = matcher.equals;
	const same = Array.isArray(want) && Array.isArray(value) ? want.length === value.length && want.every(item => value.includes(item)) : want === value;
	return same ? undefined : `wanted ${JSON.stringify(want)}, got ${shown}`;
}
