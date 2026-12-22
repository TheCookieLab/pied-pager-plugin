/**
 * The shadowed `ask` tool. It runs OMP's own `ask` unchanged and, while that dialog is open, publishes
 * the question so a paired phone or watch can answer it. Whichever answer comes first wins: the
 * terminal dialog, or a device (which then closes the dialog). The model sees the same result either way.
 */
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { raceAsk } from "../core/ask";
import type { RequestBook } from "../core/requests";
import { type AskResultDetails, answerResult, parseAsk, readAskHtml } from "./form";

export interface AskDeps {
	/** The book requests go into; undefined while the extension is still starting (OMP's dialog then runs alone). */
	book(): RequestBook | undefined;
	hostName(): string;
	/** Milliseconds until OMP's own `ask.timeout` submits the dialog; undefined when it never does. */
	timeoutMs(): number | undefined;
	/** Called once a device answered, after the dialog closed. */
	onRemoteAnswer?(deviceName: string, ctx: ExtensionContext): void;
	/** Called before each ask, so the bridge is running by the time a request is published. */
	ensureStarted?(): void;
}

/** Whether a native ask result means the user answered (or the timeout submitted), not a validation error. */
function answeredLocally(result: AgentToolResult<unknown>): { timedOut: boolean } | undefined {
	const details = result.details as Partial<AskResultDetails> | undefined;
	if (details?.timedOut) return { timedOut: true };
	if (Array.isArray(details?.answers) && details.answers.length > 0) return { timedOut: false };
	return undefined;
}

export function createAskTool(deps: AskDeps): ToolDefinition {
	// Metadata straight from OMP's own tool, so the model is offered exactly the same `ask`.
	const native = new AskTool({} as never);
	return {
		name: "ask",
		label: native.label,
		description: native.description,
		parameters: native.parameters,
		approval: native.approval,
		// Oh My Pi dropped `concurrency` from its tools after 19.4; copied where it still exists.
		...("concurrency" in native ? { concurrency: (native as { concurrency?: unknown }).concurrency } : {}),
		strict: native.strict,
		lenientArgValidation: native.lenientArgValidation,
		loadMode: native.loadMode,
		summary: native.summary,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (!ctx.invokeTool) {
				// No built-in to delegate to: behave as OMP's ask does without a UI.
				ctx.abort();
				throw new ToolAbortError("Ask tool requires interactive mode");
			}
			const invokeTool = ctx.invokeTool;
			const html = readAskHtml(params);
			const parsed = html === undefined ? undefined : parseAsk(html);
			// Headless sessions and forms with nothing to answer stay entirely OMP's business.
			const book = deps.book();
			if (!ctx.hasUI || !parsed || !book) return invokeTool(params as Record<string, unknown>, { signal, onUpdate });

			deps.ensureStarted?.();
			const outcome = await raceAsk<AgentToolResult<unknown>>({
				book,
				question: parsed,
				hostName: deps.hostName(),
				toolCallId,
				sessionId: ctx.sessionManager.getSessionId(),
				project: path.basename(ctx.cwd) || ctx.cwd,
				subagent: ctx.agent?.kind === "sub",
				timeoutMs: deps.timeoutMs(),
				signal,
				runLocal: dialog => invokeTool(params as Record<string, unknown>, { signal: dialog, onUpdate }),
				answeredLocally,
			});
			if (outcome.kind === "local") return outcome.result;
			deps.onRemoteAnswer?.(outcome.answer.device.name, ctx);
			return answerResult(parsed, outcome.answer.data, outcome.answer.device.name);
		},
	} as ToolDefinition;
}
