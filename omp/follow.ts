/**
 * Follow through on Oh My Pi: what its events say about `npm test`, and the hook that continues the agent
 * once. The rules are in `core/follow.ts`.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { PagerWindow } from "../core/commands";
import type { Follower, Reading } from "../core/follow";
import type { RuntimeHandle } from "../core/runtime";
import { isPrompt } from "../core/transcript";
import { listsSession } from "./sessions";

const MESSAGE_TYPE = "pied-pager-follow";

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value && typeof value === "object" ? (value as Fields) : {});

/** A background job's end. Anything but a clean finish or a non-zero exit is no result. */
export function readJob(job: unknown): Reading {
	const { status, exitCode } = fields(job);
	if (typeof exitCode === "number" && exitCode !== 0) return "failed";
	return status === "completed" ? "passed" : "interrupted";
}

/** A `bash` result, or the job it moved to: past a minute Oh My Pi calls it fine while it still runs. */
export function readBash(result: { isError?: boolean; details?: unknown }): Reading | { jobId: string } {
	const details = fields(result.details);
	const job = fields(details.async);
	if (job.state === "running") return typeof job.jobId === "string" ? { jobId: job.jobId } : "interrupted";
	if (details.timedOut === true) return "timed_out";
	if (typeof details.exitCode === "number" && details.exitCode !== 0) return "failed";
	if (result.isError || !result.details || details.outputIncomplete || (job.state !== undefined && job.state !== "completed")) return "interrupted";
	return "passed";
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
export function ompWindow(ctx: ExtensionContext): PagerWindow {
	return {
		cwd: ctx.cwd,
		running: () => !ctx.isIdle(),
		// `sessionModes` came after the stop hook, and without it a goal can't be told from a plain task.
		followProblem: !listsSession(ctx) ? "unlisted" : ctx.mode !== "rpc" && !ctx.sessionModes ? "old_agent" : undefined,
	};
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
		if (message.customType === "async-result") await jobs(follower, fields(message.details).jobs, "jobId");
	});
	pi.on("tool_call", async (event, ctx) => {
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
		else if (event.toolName === "ask" && !event.isError && !fields(event.details).timedOut) await follower.answered();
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
