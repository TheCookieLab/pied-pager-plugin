/**
 * Follow through on Pi: what its events say about `npm test`, and the hook that continues the agent once.
 * The rules are in `core/follow.ts`.
 */
import { type ExtensionAPI, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";
import type { PagerWindow } from "../core/commands";
import type { Follower, Reading } from "../core/follow";
import type { RuntimeHandle } from "../core/runtime";
import { isPrompt, messageText } from "../core/transcript";
import { isNewer } from "../core/update";
import { listsSession } from "./sessions";

const MESSAGE_TYPE = "pied-pager-follow";
/** The first Pi whose `agent_settled` says whether the run was aborted; the hook that continues it is older. */
const NEEDS_PI = "1.1.0";

/** A `bash` result. Pi writes how a command ended as the last line of a failed one. */
export function readBash(result: { isError: boolean; content: unknown }): Reading {
	if (!result.isError) return "passed";
	const last = messageText(result.content).trimEnd().split("\n").at(-1) ?? "";
	if (/^Command exited with code [1-9]\d*$/.test(last)) return "failed";
	return /^Command timed out after /.test(last) ? "timed_out" : "interrupted";
}

/** The window `/pager` was typed in. */
export function piWindow(ctx: ExtensionContext): PagerWindow {
	return {
		cwd: ctx.cwd,
		running: () => !ctx.isIdle(),
		followProblem: !listsSession(ctx) ? "unlisted" : isNewer(NEEDS_PI, VERSION ?? "0.0.0") ? "old_agent" : undefined,
	};
}

/** Feed this window's events to its follower. */
export function trackFollow(pi: ExtensionAPI, runtime: () => RuntimeHandle): void {
	const following = (ctx: ExtensionContext): Follower | undefined => (listsSession(ctx) ? runtime().current()?.follower : undefined);

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType === "custom") return undefined;
		const opening = await following(ctx)?.opening();
		return opening ? { message: { customType: MESSAGE_TYPE, content: opening, display: false } } : undefined;
	});
	pi.on("message_start", (event, ctx) => {
		if (isPrompt(event.message)) following(ctx)?.prompted();
	});
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		const { command } = event.input as { command?: unknown };
		if (typeof command === "string") await following(ctx)?.commandStarted(event.toolCallId, command, ctx.cwd);
	});
	pi.on("tool_result", async (event, ctx) => {
		const follower = following(ctx);
		if (!follower) return;
		if (event.toolName === "bash") await follower.commandEnded(event.toolCallId, readBash(event));
		else if (event.toolName === "ask" && !event.isError && !(event.details as { cancelled?: boolean } | undefined)?.cancelled) await follower.answered();
	});
	pi.on("agent_before_settle", async (event, ctx) => {
		const text = await following(ctx)?.stopping({
			// Another extension may have continued the agent already.
			continues: event.continue || ctx.hasPendingMessages() || event.outcome === "aborted",
			otherOwner: false,
			errored: event.outcome === "error",
		});
		return text ? { entries: [...event.entries, { type: "custom_message", customType: MESSAGE_TYPE, content: text, display: false }], continue: true } : undefined;
	});
}
