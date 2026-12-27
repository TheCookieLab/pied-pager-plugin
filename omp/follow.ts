/**
 * Follow through on Oh My Pi: what its events say about each check, the tool the agent lists them with, and the
 * hook that sends it back to work. The rules are in `core/delivery.ts` and `core/follow.ts`.
 */
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { PagerWindow } from "../core/commands";
import { type CheckResult, FOLLOW_TOOL, pickable, type PlanInput, TOOL_ARGUMENTS, TOOL_DESCRIPTION } from "../core/delivery";
import type { Follower } from "../core/follow";
import type { RuntimeHandle } from "../core/runtime";
import { isPrompt, messageText } from "../core/transcript";
import { type AskResultDetails, type ParsedAsk, parseAsk, readAskHtml } from "./form";
import { listsSession } from "./sessions";

const MESSAGE_TYPE = "pied-pager-follow";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value && typeof value === "object" ? (value as Fields) : {});

/** A background job's end. Anything but a clean finish or a non-zero exit is no result. */
export function readJob(job: unknown): CheckResult {
	const { status, exitCode, resultText, errorText } = fields(job);
	const output = [resultText, errorText].filter(text => typeof text === "string").join("\n");
	if (typeof exitCode === "number" && exitCode !== 0) return { reading: "failed", code: exitCode, output };
	return { reading: status === "completed" ? "passed" : "interrupted" };
}

/** A `bash` result, or the job it moved to: past a minute Oh My Pi calls it fine while it still runs. */
export function readBash(result: { isError?: boolean; details?: unknown; content?: unknown }): CheckResult | { jobId: string } {
	const details = fields(result.details);
	const job = fields(details.async);
	if (job.state === "running") return typeof job.jobId === "string" ? { jobId: job.jobId } : { reading: "interrupted" };
	if (details.timedOut === true) return { reading: "timed_out" };
	if (typeof details.exitCode === "number" && details.exitCode !== 0) return { reading: "failed", code: details.exitCode, output: messageText(result.content) };
	if (result.isError || !result.details || details.outputIncomplete || (job.state !== undefined && job.state !== "completed")) return { reading: "interrupted" };
	return { reading: "passed" };
}

function readAsk(input: unknown): ParsedAsk | undefined {
	try {
		const html = readAskHtml(input);
		return html === undefined ? undefined : parseAsk(html);
	} catch {
		return undefined;
	}
}

/** The options an `ask` call lets the user pick a change to the list with. */
export function askOptions(input: unknown): string[] {
	const asked = readAsk(input);
	return asked ? pickable(asked.schema) : [];
}

/** The options the user picked, or undefined when it wasn't they who answered. */
export function readAnswer(result: { isError?: boolean; input?: unknown; details?: unknown }): string[] | undefined {
	const { answers, notes, timedOut } = fields(result.details) as Partial<AskResultDetails> & { notes?: unknown };
	if (result.isError || !Array.isArray(answers) || answers.length === 0 || timedOut) return undefined;
	const offered = readAsk(result.input)?.schema.fields ?? [];
	// Oh My Pi gives a picked option as its label. A note on a question can put a condition on the pick.
	const noted = new Set((Array.isArray(notes) ? notes : []).map(note => fields(note).name));
	return answers.filter(({ name }) => !noted.has(name) && offered.some(field => field.kind === "choice" && !field.multi && field.name === name)).map(({ answer }) => answer);
}

/** The goal or loop that has the agent, if any. A mode this version doesn't know counts as one. */
export function modeOwner(modes: unknown): { active: boolean; any: boolean } {
	const known = fields(modes);
	const statuses = Object.entries(known)
		.filter(([name]) => !["plan", "vibe", "precise"].includes(name))
		.map(([, mode]) => fields(mode).status);
	return { active: statuses.includes("active"), any: !("goal" in known) || !("loop" in known) || statuses.some(status => status !== "inactive") };
}

function ownerOf(ctx: ExtensionContext): { active: boolean; any: boolean } {
	// The tests' RPC runs have no modes at all.
	return ctx.mode === "rpc" ? { active: false, any: false } : modeOwner(ctx.sessionModes?.getState());
}

/** The window `/pager` was typed in. */
export function ompWindow(pi: ExtensionAPI, ctx: ExtensionContext): PagerWindow {
	return {
		cwd: ctx.cwd,
		running: () => !ctx.isIdle(),
		// `sessionModes` came after the stop hook, and without it a goal can't be told from a plain task.
		followProblem: !listsSession(ctx) ? "unlisted" : ctx.mode !== "rpc" && !ctx.sessionModes ? "old_agent" : undefined,
		offerFollowTool: async () => {
			const active = pi.getActiveTools();
			if (!active.includes(FOLLOW_TOOL)) await pi.setActiveTools([...active, FOLLOW_TOOL]);
		},
	};
}

/** The tool the agent lists a followed task's outcomes with. Off until `/pager follow` starts one. */
export function registerFollowTool(pi: ExtensionAPI, runtime: RuntimeHandle): void {
	const { Type } = pi.typebox;
	const says = (description: string) => ({ description });
	pi.registerTool({
		name: FOLLOW_TOOL,
		label: "Follow through",
		description: TOOL_DESCRIPTION,
		parameters: Type.Object({
			outcomes: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String(says(TOOL_ARGUMENTS.id)),
						outcome: Type.String(says(TOOL_ARGUMENTS.outcome)),
						check: Type.String(says(TOOL_ARGUMENTS.check)),
						remote: Type.Optional(Type.Boolean(says(TOOL_ARGUMENTS.remote))),
					}),
					says(TOOL_ARGUMENTS.outcomes),
				),
			),
			blocked: Type.Optional(
				Type.Array(Type.Object({ id: Type.String(), reason: Type.String(says(TOOL_ARGUMENTS.reason)), needs: Type.String(says(TOOL_ARGUMENTS.needs)) }), says(TOOL_ARGUMENTS.blocked)),
			),
			offer: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String(),
						outcome: Type.Optional(Type.String(says(TOOL_ARGUMENTS.instead))),
						check: Type.Optional(Type.String(says(TOOL_ARGUMENTS.insteadCheck))),
						remote: Type.Optional(Type.Boolean()),
					}),
					says(TOOL_ARGUMENTS.offer),
				),
			),
			unchanged: Type.Optional(Type.Boolean(says(TOOL_ARGUMENTS.unchanged))),
		}),
		// It only keeps a list, so no approval mode needs to ask about it.
		approval: "read",
		defaultInactive: true,
		loadMode: "essential",
		execute: async (_id, params, _signal, _onUpdate, ctx) => {
			const text = (await runtime.current()?.follower.plan(params as PlanInput, ctx.cwd)) ?? "Pied Pager is still starting. Try again in a moment.";
			return { content: [{ type: "text", text }], details: {} };
		},
	} as ToolDefinition);
}

function lastStop(messages: readonly unknown[] | undefined): unknown {
	return [...(messages ?? [])].reverse().map(fields).find(message => message.role === "assistant")?.stopReason;
}

/** Feed this window's events to its follower. */
export function trackFollow(pi: ExtensionAPI, runtime: RuntimeHandle): void {
	const following = (ctx: ExtensionContext): Follower | undefined => (listsSession(ctx) ? runtime.current()?.follower : undefined);
	const jobs = async (follower: Follower, list: unknown, id: "id" | "jobId") => {
		for (const job of Array.isArray(list) ? list.map(fields) : []) {
			if (typeof job[id] === "string" && job.status !== "running") await follower.jobEnded(job[id], readJob(job));
		}
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason === "revive") return undefined;
		const opening = await following(ctx)?.opening();
		return opening ? { message: { customType: MESSAGE_TYPE, content: opening, display: false } } : undefined;
	});
	pi.on("message_start", async (event, ctx) => {
		const follower = following(ctx);
		if (!follower) return;
		if (isPrompt(event.message)) follower.prompted();
		const message = fields(event.message);
		if (message.role === "assistant") follower.messaging();
		if (message.customType === "async-result") await jobs(follower, fields(message.details).jobs, "jobId");
	});
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "ask") following(ctx)?.asked(event.toolCallId, askOptions(event.input));
		if (event.toolName !== "bash") return;
		const { command, name } = fields(event.input);
		// A named command is a service, which never finishes.
		if (typeof command === "string" && !name) await following(ctx)?.commandStarted(event.toolCallId, command, ctx.cwd);
	});
	pi.on("tool_result", async (event, ctx) => {
		const follower = following(ctx);
		if (!follower) return;
		if (event.toolName === "bash") await follower.commandEnded(event.toolCallId, readBash(event));
		else if (event.toolName === "wait") await jobs(follower, fields(event.details).jobs, "id");
		else if (event.toolName === "ask") {
			const picked = readAnswer(event);
			if (picked) await follower.answered(event.toolCallId, picked);
			else follower.unanswered(event.toolCallId);
		}
	});
	pi.on("tool_approval_resolved", (event, ctx) => {
		if (!event.approved) following(ctx)?.denied();
	});
	pi.on("session_stop", async (event, ctx) => {
		const owner = ownerOf(ctx);
		const text = await following(ctx)?.stopping({
			continues: owner.active || ctx.hasPendingMessages(),
			otherOwner: owner.any,
			errored: fields(event.last_assistant_message).stopReason === "error",
		});
		return text ? { continue: true, additionalContext: text } : undefined;
	});
}

/** The run ended: record the outcome before the session settles. False when a newer run overtook it. */
export function settleFollow(follower: Follower, event: { messages?: readonly unknown[]; willContinue?: boolean }, ctx: ExtensionContext): Promise<boolean> {
	return follower.settled({
		aborted: lastStop(event.messages) === "aborted",
		continues: event.willContinue === true || ownerOf(ctx).active || ctx.hasPendingMessages(),
	});
}
