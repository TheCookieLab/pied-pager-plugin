import type { PlanInput } from "../../core/delivery";

/** What the scripted models of `follow.test.ts` do, one step per model call, given as JSON in the environment. */
export interface FollowScriptStep {
	/** Arguments for one call of the tool that lists a followed task's outcomes. */
	list?: PlanInput;
	/** Shell commands to run, all in one message. */
	bash?: string[];
	/** Seconds for each of them. Oh My Pi moves a command to the background a second before this. */
	timeout?: number;
	/** Oh My Pi's tool that waits for background jobs. */
	wait?: boolean;
	say?: string;
}

export function followScript(): () => FollowScriptStep {
	const steps = JSON.parse(process.env.PIED_PAGER_TEST_SCRIPT ?? "[]") as FollowScriptStep[];
	return () => steps.shift() ?? { say: "All done." };
}

export function toolCalls(step: FollowScriptStep): Array<{ name: string; arguments: Record<string, unknown> }> {
	const calls = (step.bash ?? []).map(command => ({ name: "bash", arguments: { command, ...(step.timeout ? { timeout: step.timeout } : {}) } as Record<string, unknown> }));
	if (step.list) calls.unshift({ name: "follow_through", arguments: { ...step.list } });
	return step.wait ? [...calls, { name: "wait", arguments: {} }] : calls;
}
