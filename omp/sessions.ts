/**
 * This Oh My Pi window's main session, for the session list on devices: where it stands from run events,
 * and summaries from OMP's tiny model role (falling back to smol).
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { takeLaunch } from "../core/launch";
import type { RuntimeHandle } from "../core/runtime";
import type { CompactOutcome, CompactPort, ModelPort, PromptPort, SessionSource, Summarize } from "../core/sessions";
import { compactFailure, listsRpc, wireModel } from "../core/sessions";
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

/** Oh My Pi has no event for a change of model or thinking level, so the window looks this often. */
const MODEL_CHECK_MS = 3000;

/**
 * The thinking levels Oh My Pi offers for a model: the efforts its catalog lists, and `off` where the model
 * can stop thinking. Its own `inherit`, `persistent` and auto stay at the keyboard.
 */
export function ompThinkingLevels(model: { reasoning?: boolean; thinking?: { efforts?: readonly string[]; requiresEffort?: boolean; suppressWhenOff?: boolean } } | undefined): string[] {
	if (!model) return [];
	const efforts = model.reasoning ? (model.thinking?.efforts ?? []) : [];
	const off = !model.thinking?.requiresEffort || model.thinking.suppressWhenOff === true;
	return [...(off ? ["off"] : []), ...efforts];
}

/** What this window's session runs on, and how a device changes it: for this session only, as `/model` does. */
function modelPort(pi: ExtensionAPI, ctx: ExtensionContext): ModelPort {
	return {
		current: () => ({ model: ctx.models.current(), thinking: pi.getThinkingLevel() }),
		thinkingLevels: () => ompThinkingLevels(ctx.models.current()),
		available: () => ctx.models.list().flatMap(model => wireModel(model) ?? []),
		setModel: async (provider, id) => {
			const model = ctx.modelRegistry.find(provider, id);
			if (!model) return "unknown_model";
			// False when the user has no key or sign-in for it; the session then stays as it was.
			return (await pi.setModel(model)) ? "switched" : "no_auth";
		},
		setThinking: level => pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]),
	};
}

/**
 * Compacting for a device is Oh My Pi's own `/compact`, with the method and model its settings pick. In the
 * terminal the call resolves however it went, so the callbacks say which way; without either, it never began.
 */
function compactPort(ctx: ExtensionContext): CompactPort {
	return {
		compact: signal =>
			new Promise<CompactOutcome>(resolve => {
				ctx.compact({
					signal,
					onComplete: () => resolve("compacted"),
					onError: error => resolve(compactFailure(error, signal.aborted)),
				}).then(
					() => resolve(signal.aborted ? "cancelled" : "failed"),
					error => resolve(compactFailure(error, signal.aborted)),
				);
			}),
		percent: () => ctx.getContextUsage()?.percent,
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
		models: modelPort(pi, ctx),
		compaction: compactPort(ctx),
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
	let modelCheck: ReturnType<typeof setInterval> | undefined;
	const start = async (ctx: ExtensionContext) => {
		if (!listsSession(ctx)) return;
		remember(ctx);
		try {
			const ready = await runtime.ready;
			const source = sourceOf(pi, ctx);
			ready.sessions.start(source);
			// `/model` and the thinking keys at the desk reach devices within a few seconds.
			modelCheck ??= setInterval(() => tracker()?.modelChanged(), MODEL_CHECK_MS);
			modelCheck.unref?.();
			// A window a device started collects its first prompt now that its session is tracked.
			await takeLaunch(ready, source.sessionId);
		} catch {}
	};
	pi.on("session_start", (_event, ctx) => start(ctx));
	for (const event of ["session_switch", "session_branch", "session_tree", "session_clear"] as const) {
		pi.on(event as "session_switch", (_event, ctx) => start(ctx));
	}
	pi.on("session_shutdown", () => {
		clearInterval(modelCheck);
		modelCheck = undefined;
	});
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
