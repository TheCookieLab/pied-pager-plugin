/**
 * This Pi window's session, for the session list on devices. Pi has no model roles, so summaries use the
 * model named in Pied Pager's config, else the cheapest signed-in model of the session's provider.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { takeLaunch } from "../core/launch";
import type { RuntimeHandle } from "../core/runtime";
import type { PromptPort, SessionSource, Summarize } from "../core/sessions";
import { listsRpc } from "../core/sessions";
import type { HostState } from "../core/state";
import type { TranscriptEntry } from "../core/transcript";

/** Only the terminal: print, JSON and RPC runs have nobody at the keyboard. */
export function listsSession(ctx: ExtensionContext): boolean {
	return ctx.hasUI && (ctx.mode === "tui" || (ctx.mode === "rpc" && listsRpc()));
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
		agent: "pi",
		project: path.basename(ctx.cwd) || ctx.cwd,
		cwd: path.resolve(ctx.cwd),
		title: () => {
			try {
				return pi.getSessionName();
			} catch {
				return undefined;
			}
		},
		entries: () => manager.getBranch() as unknown as TranscriptEntry[],
		isCurrent: () => manager.getSessionId() === sessionId,
		prompts: promptPort(pi, ctx),
	};
}

type PiModel = NonNullable<ExtensionContext["model"]>;

/** The configured model, or the cheapest available model of the session's own provider. */
export function summaryModel(ctx: ExtensionContext, configured: string): PiModel | undefined {
	const available = ctx.modelRegistry.getAvailable() as PiModel[];
	if (configured) {
		const [provider, ...rest] = configured.split("/");
		const id = rest.join("/");
		const match = available.find(model => (id ? model.provider === provider && model.id === id : model.id === configured));
		if (match) return match;
	}
	const provider = ctx.model?.provider;
	const candidates = available.filter(model => model.provider === provider);
	const price = (model: PiModel) => (model.cost?.input ?? Number.POSITIVE_INFINITY) + (model.cost?.output ?? 0) / 4;
	return [...candidates].sort((a, b) => price(a) - price(b))[0] ?? ctx.model;
}

export function piSummarizer(current: () => ExtensionContext | undefined): (state: HostState) => Summarize | undefined {
	return state => {
		const ctx = current();
		if (!ctx) return undefined;
		return async (instructions, digest, signal) => {
			const model = summaryModel(ctx, state.summaryModel());
			if (!model) return undefined;
			const reply = await ctx.modelRegistry.complete(
				model,
				{ systemPrompt: instructions, messages: [{ role: "user", content: [{ type: "text", text: digest }], timestamp: Date.now() }] },
				{ signal, maxTokens: 300, cacheRetention: "none" } as never,
			);
			if (reply.stopReason === "aborted" || reply.stopReason === "error") return undefined;
			return reply.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map(block => block.text)
				.join("\n") || undefined;
		};
	};
}

/** Feed this window's run events to its session tracker. */
export function trackSessions(pi: ExtensionAPI, runtime: () => RuntimeHandle, remember: (ctx: ExtensionContext) => void): void {
	const tracker = () => runtime().current()?.sessions;
	pi.on("session_start", async (_event, ctx) => {
		if (!listsSession(ctx)) return;
		remember(ctx);
		try {
			const ready = await runtime().ready;
			const source = sourceOf(pi, ctx);
			ready.sessions.start(source);
			// A window a device started collects its first prompt now that its session is tracked.
			await takeLaunch(ready, source.sessionId);
		} catch {}
	});
	pi.on("session_info_changed", (_event, ctx) => {
		if (listsSession(ctx)) tracker()?.retitle();
	});
	pi.on("agent_start", (_event, ctx) => {
		if (!listsSession(ctx)) return;
		remember(ctx);
		runtime().current()?.follower.runStarted();
		tracker()?.runStart();
	});
	pi.on("agent_settled", async (event, ctx) => {
		if (!listsSession(ctx)) return;
		const follower = runtime().current()?.follower;
		if (follower?.active && !(await follower.settled({ aborted: event.aborted, continues: ctx.hasPendingMessages() }))) return;
		tracker()?.runEnd();
	});
	pi.on("tool_execution_start", (event, ctx) => {
		if (listsSession(ctx)) tracker()?.tool(event.toolName, event.args);
	});
	pi.on("tool_execution_end", (_event, ctx) => {
		if (listsSession(ctx)) tracker()?.toolEnd();
	});
}
