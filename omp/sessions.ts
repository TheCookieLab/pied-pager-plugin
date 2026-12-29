/**
 * This Oh My Pi window's main session, for the session list on devices: where it stands from run events,
 * and summaries from OMP's tiny model role (falling back to smol).
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { takeLaunch } from "../core/launch";
import type { RuntimeHandle } from "../core/runtime";
import type { PromptPort, SessionSource, Summarize } from "../core/sessions";
import { listsRpc } from "../core/sessions";
import type { HostState } from "../core/state";
import type { TranscriptEntry } from "../core/transcript";
import { settleFollow } from "./follow";

/** Print, JSON and RPC runs have nobody at the keyboard, and subagents fold into their parent. */
export function listsSession(ctx: ExtensionContext): boolean {
	return ctx.hasUI && (ctx.mode === undefined || ctx.mode === "tui" || (ctx.mode === "rpc" && listsRpc())) && ctx.agent?.kind !== "sub";
}

/**
 * How a device's prompt reaches this window's agent: as a plain user message (slash commands and templates are
 * never expanded), starting a run when idle and queued behind (or steering) the one that is going otherwise.
 */
function promptPort(pi: ExtensionAPI, ctx: ExtensionContext): PromptPort {
	return {
		send: async (text, deliverAs) => {
			await pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs });
		},
		isIdle: () => ctx.isIdle(),
		abort: () => ctx.abort(),
		notify: text => {
			if (ctx.hasUI) ctx.ui.notify(text, "info");
		},
	};
}

function sourceOf(pi: ExtensionAPI, ctx: ExtensionContext): SessionSource {
	const manager = ctx.sessionManager;
	const sessionId = manager.getSessionId();
	return {
		sessionId,
		agent: "omp",
		project: path.basename(ctx.cwd) || ctx.cwd,
		cwd: path.resolve(ctx.cwd),
		title: () => {
			try {
				return pi.getSessionName() ?? manager.getSessionName?.();
			} catch {
				return undefined;
			}
		},
		entries: () => manager.getBranch() as unknown as TranscriptEntry[],
		isCurrent: () => manager.getSessionId() === sessionId,
		prompts: promptPort(pi, ctx),
	};
}

function replyText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map(block => block.text)
		.join("\n");
}

/**
 * The summary call: the model named in Pied Pager's config, else OMP's tiny role, else smol. Never the
 * session's own (big) model: a digest needs only a small one.
 */
export function ompSummarizer(current: () => ExtensionContext | undefined): (state: HostState) => Summarize | undefined {
	return state => {
		const ctx = current();
		if (!ctx) return undefined;
		return async (instructions, digest, signal) => {
			const configured = state.summaryModel();
			const model = (configured && ctx.models.resolve(configured)) || ctx.models.resolve("@tiny") || ctx.models.resolve("@smol");
			if (!model) return undefined;
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok) return undefined;
			const { completeSimple } = await import("@oh-my-pi/pi-ai");
			const reply = await completeSimple(
				model,
				{ systemPrompt: [instructions], messages: [{ role: "user", content: digest, timestamp: Date.now() }] },
				{ apiKey: auth.apiKey, headers: auth.headers, signal, maxTokens: 300, disableReasoning: true },
			);
			return replyText(reply.content) || undefined;
		};
	};
}

/** Feed this window's run events to its session tracker. */
export function trackSessions(pi: ExtensionAPI, runtime: RuntimeHandle, remember: (ctx: ExtensionContext) => void): void {
	const tracker = () => runtime.current()?.sessions;
	const start = async (ctx: ExtensionContext) => {
		if (!listsSession(ctx)) return;
		remember(ctx);
		try {
			const ready = await runtime.ready;
			const source = sourceOf(pi, ctx);
			ready.sessions.start(source);
			// A window a device started collects its first prompt now that its session is tracked.
			await takeLaunch(ready, source.sessionId);
		} catch {}
	};
	pi.on("session_start", (_event, ctx) => start(ctx));
	for (const event of ["session_switch", "session_branch", "session_tree", "session_clear"] as const) {
		pi.on(event as "session_switch", (_event, ctx) => start(ctx));
	}
	pi.on("agent_start", (_event, ctx) => {
		if (!listsSession(ctx)) return;
		remember(ctx);
		runtime.current()?.follower.runStarted();
		tracker()?.runStart();
	});
	pi.on("agent_end", async (event, ctx) => {
		if (!listsSession(ctx)) return;
		const follower = runtime.current()?.follower;
		if (follower?.active && !(await settleFollow(follower, event, ctx))) return;
		// A run that continues by itself hasn't settled yet.
		if (!event.willContinue) tracker()?.runEnd();
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (listsSession(ctx)) tracker()?.tool(event.toolName, event.args);
	});
	pi.on("tool_execution_end", (_event, ctx) => {
		if (listsSession(ctx)) tracker()?.toolEnd();
	});
}
