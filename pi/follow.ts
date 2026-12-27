/**
 * Follow through on Pi: what its events say about each check, the tool the agent lists them with, and the hook
 * that sends it back to work. The rules are in `core/delivery.ts` and `core/follow.ts`.
 */
import { type ExtensionAPI, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PagerWindow } from "../core/commands";
import { type CheckResult, FOLLOW_TOOL, pickable, TOOL_ARGUMENTS, TOOL_DESCRIPTION } from "../core/delivery";
import type { Follower } from "../core/follow";
import type { RuntimeHandle } from "../core/runtime";
import { isPrompt, messageText } from "../core/transcript";
import { isNewer } from "../core/update";
import { argumentsProblem, type AskArgs, buildQuestion, type PiAskDetails } from "./questions";
import { listsSession } from "./sessions";

const MESSAGE_TYPE = "pied-pager-follow";
/** The first Pi whose `agent_settled` says whether the run was aborted; the hook that continues it is older. */
const NEEDS_PI = "1.1.0";

/** A `bash` result. Pi writes how a command ended as the last line of a failed one. */
export function readBash(result: { isError: boolean; content: unknown }): CheckResult {
	if (!result.isError) return { reading: "passed" };
	const output = messageText(result.content).trimEnd();
	const last = output.split("\n").at(-1) ?? "";
	const code = /^Command exited with code ([1-9]\d*)$/.exec(last)?.[1];
	if (code) return { reading: "failed", code: Number(code), output };
	return { reading: /^Command timed out after /.test(last) ? "timed_out" : "interrupted" };
}

/** The options an `ask` call lets the user pick a change to the list with. */
export function askOptions(input: unknown): string[] {
	const args = input as AskArgs;
	return argumentsProblem(args) ? [] : pickable(buildQuestion(args).schema);
}

/** The options the user picked, or undefined when there was no answer. */
export function readAnswer(result: { isError: boolean; input: unknown; details?: unknown }): string[] | undefined {
	const { answers, cancelled } = (result.details ?? {}) as Partial<PiAskDetails>;
	if (result.isError || cancelled || !answers) return undefined;
	const args = result.input as AskArgs;
	if (argumentsProblem(args)) return [];
	return buildQuestion(args).fields.flatMap(({ id, multi, options }) => (multi ? [] : (options ?? []).filter(option => option.value === answers[id]).map(option => option.label)));
}

/** The window `/pager` was typed in. */
export function piWindow(pi: ExtensionAPI, ctx: ExtensionContext): PagerWindow {
	return {
		cwd: ctx.cwd,
		running: () => !ctx.isIdle(),
		followProblem: !listsSession(ctx) ? "unlisted" : isNewer(NEEDS_PI, VERSION ?? "0.0.0") ? "old_agent" : undefined,
		offerFollowTool: () => {
			const active = pi.getActiveTools();
			if (!active.includes(FOLLOW_TOOL)) pi.setActiveTools([...active, FOLLOW_TOOL]);
		},
	};
}

const PlanParams = Type.Object({
	outcomes: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: TOOL_ARGUMENTS.id }),
				outcome: Type.String({ description: TOOL_ARGUMENTS.outcome }),
				check: Type.String({ description: TOOL_ARGUMENTS.check }),
				remote: Type.Optional(Type.Boolean({ description: TOOL_ARGUMENTS.remote })),
			}),
			{ description: TOOL_ARGUMENTS.outcomes },
		),
	),
	blocked: Type.Optional(
		Type.Array(Type.Object({ id: Type.String(), reason: Type.String({ description: TOOL_ARGUMENTS.reason }), needs: Type.String({ description: TOOL_ARGUMENTS.needs }) }), {
			description: TOOL_ARGUMENTS.blocked,
		}),
	),
	offer: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String(),
				outcome: Type.Optional(Type.String({ description: TOOL_ARGUMENTS.instead })),
				check: Type.Optional(Type.String({ description: TOOL_ARGUMENTS.insteadCheck })),
				remote: Type.Optional(Type.Boolean()),
			}),
			{ description: TOOL_ARGUMENTS.offer },
		),
	),
	unchanged: Type.Optional(Type.Boolean({ description: TOOL_ARGUMENTS.unchanged })),
});

/** The tool the agent lists a followed task's outcomes with. Off until `/pager follow` starts one. */
export function registerFollowTool(pi: ExtensionAPI, runtime: () => RuntimeHandle): void {
	pi.registerTool({
		name: FOLLOW_TOOL,
		label: "Follow through",
		description: TOOL_DESCRIPTION,
		parameters: PlanParams,
		exposure: "model-only",
		defaultActive: false,
		// The list settles before a command from the same message is matched against it.
		executionMode: "sequential",
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const text = (await runtime().current()?.follower.plan(params, ctx.cwd)) ?? "Pied Pager is still starting. Try again in a moment.";
			return { content: [{ type: "text", text }], details: {} };
		},
	});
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
		else if (event.message.role === "assistant") following(ctx)?.messaging();
	});
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "ask") following(ctx)?.asked(event.toolCallId, askOptions(event.input));
		if (event.toolName !== "bash") return;
		const { command } = event.input as { command?: unknown };
		if (typeof command === "string") await following(ctx)?.commandStarted(event.toolCallId, command, ctx.cwd);
	});
	pi.on("tool_result", async (event, ctx) => {
		const follower = following(ctx);
		if (!follower) return;
		if (event.toolName === "bash") await follower.commandEnded(event.toolCallId, readBash(event));
		else if (event.toolName === "ask") {
			const picked = readAnswer(event);
			if (picked) await follower.answered(event.toolCallId, picked);
			else follower.unanswered(event.toolCallId);
		}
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
