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
	/** One question, answered by picking from these options. */
	ask?: { question: string; options: string[] };
	say?: string;
}

export function followScript(): () => FollowScriptStep {
	const steps = JSON.parse(process.env.PIED_PAGER_TEST_SCRIPT ?? "[]") as FollowScriptStep[];
	return () => steps.shift() ?? { say: "All done." };
}

/** `ask` takes a form on Oh My Pi and a list of questions on Pi. */
function askArguments(agent: "omp" | "pi", { question, options }: NonNullable<FollowScriptStep["ask"]>): Record<string, unknown> {
	if (agent === "pi") return { questions: [{ id: "pick", question, options: options.map((label, index) => ({ label, value: `v${index}` })) }] };
	return { html: `<form><fieldset><legend>${question}</legend>${options.map((label, index) => `<label><input type="radio" name="pick" value="v${index}"> ${label}</label>`).join("")}</fieldset></form>` };
}

export function toolCalls(agent: "omp" | "pi", step: FollowScriptStep): Array<{ name: string; arguments: Record<string, unknown> }> {
	const calls = (step.bash ?? []).map(command => ({ name: "bash", arguments: { command, ...(step.timeout ? { timeout: step.timeout } : {}) } as Record<string, unknown> }));
	if (step.list) calls.unshift({ name: "follow_through", arguments: { ...step.list } });
	if (step.ask) calls.push({ name: "ask", arguments: askArguments(agent, step.ask) });
	return step.wait ? [...calls, { name: "wait", arguments: {} }] : calls;
}
