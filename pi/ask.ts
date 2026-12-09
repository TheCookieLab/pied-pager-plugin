/**
 * Pi's `ask` tool. Pi has none built in, so this one is complete on its own: it asks in the terminal
 * and, while it waits, publishes the question so a paired phone or watch can answer it. The first
 * answer wins; a device answer closes the terminal dialog. The model sees the same result either way.
 */
import * as path from "node:path";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { raceAsk } from "../core/ask";
import type { FormData } from "../core/protocol";
import type { RequestBook } from "../core/requests";
import { askInTerminal } from "./dialog";
import { AskParams, answerResult, argumentsProblem, buildQuestion, cancelledResult, type PiAskDetails } from "./questions";

export interface AskDeps {
	/** The book requests go into; undefined while the extension is still starting (the terminal then asks alone). */
	book(): RequestBook | undefined;
	hostName(): string;
	/** Called once a device answered, after the dialog closed. */
	onRemoteAnswer?(deviceName: string, ctx: ExtensionContext): void;
	/** Called before each ask, so the bridge is running by the time a request is published. */
	ensureStarted?(): void;
	/**
	 * The paired devices, and whether they can reach this computer right now, so the dialog tells the
	 * user truthfully whether they can answer elsewhere.
	 */
	devices?(): { names: string[]; reach: "reachable" | "unreachable" | "unknown" };
}

/** The line under the first question: whether paired devices can answer it too. */
export function devicesNote(names: readonly string[], reach: "reachable" | "unreachable" | "unknown" = "reachable"): string | undefined {
	if (names.length === 0 || reach === "unknown") return undefined;
	if (reach === "unreachable") return "📵 Your paired devices can't reach this computer right now (/pager status says why), so answer here.";
	const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
	return `📟 Also on ${new Intl.ListFormat("en", { type: "disjunction" }).format(shown)}. Answer wherever's handy.`;
}

const DESCRIPTION = [
	"Ask the user one or more questions and wait for the answers.",
	"Use it when you need a decision, a preference or a missing fact before you go on, rather than guessing.",
	"Prefer options to typed answers: give 2-5 short, distinct options, mark the one you'd choose with `recommended`, and put the tradeoffs in `context` so the user can decide without scrolling back.",
	"Ask related questions in one call. The user may answer away from the computer, so make each question make sense on its own.",
].join(" ");

export function createAskTool(deps: AskDeps): ToolDefinition<typeof AskParams, PiAskDetails> {
	return {
		name: "ask",
		label: "Ask",
		description: DESCRIPTION,
		promptSnippet: "ask: ask the user questions (with options and a recommendation) and wait for the answers",
		parameters: AskParams,
		exposure: "model-only",
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const problem = argumentsProblem(params);
			if (problem) throw new Error(problem);
			if (!ctx.hasUI) throw new Error("ask needs an interactive session: nobody is here to answer.");
			const question = buildQuestion(params);
			const book = deps.book();
			const devices = book ? deps.devices?.() : undefined;
			const note = devices ? devicesNote(devices.names, devices.reach) : undefined;
			const local = (dialog: AbortSignal) => askInTerminal(ctx.ui, question, dialog, note);
			const localResult = (data: FormData | undefined) => (data ? answerResult(data) : cancelledResult());

			if (!book) {
				const controller = new AbortController();
				signal?.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
				return localResult(await local(signal?.aborted ? AbortSignal.abort(signal.reason) : controller.signal));
			}

			deps.ensureStarted?.();
			const outcome = await raceAsk<FormData | undefined>({
				book,
				question,
				hostName: deps.hostName(),
				toolCallId,
				sessionId: ctx.sessionManager.getSessionId(),
				project: path.basename(ctx.cwd) || ctx.cwd,
				subagent: false,
				signal,
				runLocal: local,
				answeredLocally: data => (data ? { timedOut: false } : undefined),
			});
			if (outcome.kind === "local") return localResult(outcome.result);
			deps.onRemoteAnswer?.(outcome.answer.device.name, ctx);
			return answerResult(outcome.answer.data, outcome.answer.device.name);
		},
	};
}
