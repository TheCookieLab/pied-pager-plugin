/**
 * Runs end-to-end scenarios through a real {@link RequestBook}: each one is published exactly as an
 * agent's `ask` publishes it, so it travels the real path (the hub, the signed event stream, push banners
 * through the relay, the app, the Watch) and the answer comes back through the same checks a real answer
 * meets. The runner then compares what came back with what the scenario expects.
 *
 * Dev-only: `dev/` is left out of the npm package.
 */
import { uuidv7 } from "../core/crypto";
import type { FormData, RequestState } from "../core/protocol";
import type { Question } from "../core/question";
import type { RemoteAnswer, RequestBook } from "../core/requests";
import { mismatch, type Scenario } from "./scenarios";

export type Outcome =
	| { kind: "answered"; data: FormData; deviceName: string; revision: number }
	| { kind: "closed"; state: Exclude<RequestState, "open">; by?: string }
	| { kind: "skipped"; why: string }
	| { kind: "timed_out" }
	| { kind: "stopped" };

export interface ScenarioResult {
	scenario: Scenario;
	outcome: Outcome;
	passed: boolean;
	/** What was wrong, or what the tester should have seen, one line each. */
	notes: string[];
	ms: number;
}

export interface RunOptions {
	book: RequestBook;
	hostName: string;
	/** Progress lines for the terminal. */
	log(line: string): void;
	/** How long to wait for an answer before calling the scenario failed. Default 5 minutes. */
	answerTimeoutMs?: number;
	/** Multiplies every step's delay: the automatic run passes a small number. Default 1. */
	timeScale?: number;
	/** Whether Oh My Pi's form parser can load (cards). Default: try it. */
	ompAvailable?: boolean;
	signal?: AbortSignal;
}

/** The project label devices show, so nobody mistakes a test for their agent asking. */
export const DEBUG_PROJECT = "🧪 Pied Pager test";

async function ompLoads(): Promise<boolean> {
	try {
		await import("../omp/form");
		return true;
	} catch {
		return false;
	}
}

/** Runs the scenarios one at a time, like an agent asks one question at a time. */
export async function runScenarios(scenarios: readonly Scenario[], options: RunOptions): Promise<ScenarioResult[]> {
	const omp = options.ompAvailable ?? (scenarios.some(s => s.ompOnly) ? await ompLoads() : false);
	const results: ScenarioResult[] = [];
	for (const [index, scenario] of scenarios.entries()) {
		if (options.signal?.aborted) {
			results.push({ scenario, outcome: { kind: "stopped" }, passed: false, notes: [], ms: 0 });
			continue;
		}
		if (scenario.ompOnly && !omp) {
			results.push({ scenario, outcome: { kind: "skipped", why: "needs Oh My Pi" }, passed: true, notes: ["Skipped: only Oh My Pi's forms have swipe cards."], ms: 0 });
			continue;
		}
		options.log(`▶︎ ${index + 1}/${scenarios.length} ${scenario.id}: ${scenario.title}`);
		const result = await runOne(scenario, options);
		results.push(result);
		if (result.outcome.kind === "stopped") {
			for (const rest of scenarios.slice(index + 1)) results.push({ scenario: rest, outcome: { kind: "stopped" }, passed: false, notes: [], ms: 0 });
			break;
		}
		options.log(`${result.passed ? "✅" : "❌"} ${scenario.id}: ${describeOutcome(result.outcome)}${result.notes.length ? ` · ${result.notes.join(" · ")}` : ""}`);
	}
	return results;
}

async function runOne(scenario: Scenario, options: RunOptions): Promise<ScenarioResult> {
	const started = Date.now();
	const { book } = options;
	const scale = options.timeScale ?? 1;
	const sessionId = `debug-${uuidv7()}`;
	const timers: ReturnType<typeof setTimeout>[] = [];
	let finish!: (outcome: Outcome) => void;
	const done = new Promise<Outcome>(resolve => (finish = resolve));
	let settled = false;
	const settle = (outcome: Outcome) => {
		if (settled) return;
		settled = true;
		finish(outcome);
	};

	const publish = (question: Question) =>
		book.publish(
			{
				question,
				toolCallId: `debug-${scenario.id}`,
				sessionId,
				project: DEBUG_PROJECT,
				subagent: false,
				expiresAt: scenario.answerWindowSeconds ? new Date(Date.now() + scenario.answerWindowSeconds * 1000 * scale).toISOString() : null,
			},
			(answer: RemoteAnswer) => settle({ kind: "answered", data: answer.data, deviceName: answer.device.name, revision: book.get(request.requestId)?.revision ?? 0 }),
		);

	let request = publish(await scenario.question());
	for (const step of scenario.steps ?? []) {
		const timer = setTimeout(async () => {
			if (settled) return;
			if (step.action === "revise") {
				// How an agent re-asks: its dialog closes, then it asks again in the same session.
				book.close(request.requestId, "cancelled");
				request = publish(await step.question());
				options.log(`  ↻ ${scenario.id}: the question changed (revision ${request.revision})`);
			} else if (step.action === "cancel") {
				book.close(request.requestId, "cancelled");
				settle({ kind: "closed", state: "cancelled" });
			} else {
				const timedOut = step.action === "expire";
				book.close(request.requestId, "accepted", { kind: "local", hostName: options.hostName, timedOut });
				settle({ kind: "closed", state: "accepted", by: timedOut ? "the answer window" : "the computer" });
			}
		}, step.afterMs * scale);
		timers.push(timer);
	}
	const timeout = setTimeout(() => settle({ kind: "timed_out" }), options.answerTimeoutMs ?? 5 * 60_000);
	const onAbort = () => settle({ kind: "stopped" });
	options.signal?.addEventListener("abort", onAbort, { once: true });
	// The window's session ended under the run (book.endAll): nothing more can be asked or answered.
	const unsubscribe = book.subscribe(changed => {
		if (changed.requestId === request.requestId && changed.state === "session_ended") settle({ kind: "stopped" });
	});

	const outcome = await done;
	clearTimeout(timeout);
	for (const timer of timers) clearTimeout(timer);
	options.signal?.removeEventListener("abort", onAbort);
	unsubscribe();
	// Whatever is still open goes away, as it would when an agent's dialog closes.
	book.close(request.requestId, "cancelled");
	return { scenario, outcome, ...judge(scenario, outcome), ms: Date.now() - started };
}

export function judge(scenario: Scenario, outcome: Outcome): { passed: boolean; notes: string[] } {
	const expect = scenario.expect;
	if (expect.kind === "closed") {
		if (outcome.kind === "closed") return { passed: true, notes: ["Check: the device showed it closed and left the list."] };
		if (outcome.kind === "answered") return { passed: false, notes: ["A device answered before it closed; this one tests the close."] };
		return { passed: false, notes: [] };
	}
	if (outcome.kind !== "answered") return { passed: false, notes: [] };
	const notes: string[] = [];
	if (expect.revision !== undefined && outcome.revision !== expect.revision) notes.push(`answered revision ${outcome.revision}, wanted ${expect.revision}`);
	for (const [field, matcher] of Object.entries(expect.fields)) {
		const problem = mismatch(matcher, outcome.data[field]);
		if (problem) notes.push(`${field}: ${problem}`);
	}
	return { passed: notes.length === 0, notes };
}

export function describeOutcome(outcome: Outcome): string {
	switch (outcome.kind) {
		case "answered":
			return `answered on ${outcome.deviceName}: ${JSON.stringify(outcome.data)}`;
		case "closed":
			return outcome.state === "accepted" ? `answered by ${outcome.by ?? "the computer"}` : `closed (${outcome.state})`;
		case "skipped":
			return `skipped (${outcome.why})`;
		case "timed_out":
			return "nobody answered in time";
		case "stopped":
			return "stopped";
	}
}

/** The closing lines: a tally, then each failure. */
export function summary(results: readonly ScenarioResult[]): string[] {
	const ran = results.filter(r => r.outcome.kind !== "skipped" && r.outcome.kind !== "stopped");
	const passed = ran.filter(r => r.passed).length;
	const stopped = results.some(r => r.outcome.kind === "stopped");
	const headline =
		ran.length === 0
			? "🧪 Stopped before any scenario finished. /pager debug run starts again."
			: passed === ran.length && !stopped
				? `🎉 All ${ran.length} scenarios passed end to end.`
				: `🧪 ${passed} of ${ran.length} scenarios passed${stopped ? " before the run was stopped" : ""}.`;
	const lines = [headline];
	for (const result of results) {
		if (result.outcome.kind === "skipped" || result.outcome.kind === "stopped" || result.passed) continue;
		lines.push(`  ❌ ${result.scenario.id}: ${describeOutcome(result.outcome)}${result.notes.length ? ` · ${result.notes.join(" · ")}` : ""}`);
	}
	return lines;
}
