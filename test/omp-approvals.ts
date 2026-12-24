/**
 * A stand-in Oh My Pi window for approval tests. The gate is Oh My Pi's own code from the pinned package
 * (`requiresApproval` decides whether a call asks, `requestApproval` and `ApprovalBroker` run the prompt and
 * report it to extensions); only the terminal is faked: a select menu the test answers, the way Oh My Pi's
 * RPC and ACP hosts show an approval.
 */
import { type ApprovalMode, ApprovalBroker, type ApprovalOutcome, extensionAnswerable, requestApproval, requiresApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { Type } from "typebox";

type Handler = (event: never, ctx: never) => unknown;

/** An approval menu open in the stand-in terminal. */
export interface TerminalPrompt {
	text: string;
	labels: string[];
	/** Pick a label, as the person at the keyboard would. */
	pick(label: string): void;
	/** Whether Oh My Pi closed the menu itself (an extension answered, or the call was aborted). */
	closed: boolean;
}

export interface WindowOptions {
	mode?: ApprovalMode;
	/** A window without a terminal: print or JSON runs. */
	hasUI?: boolean;
	/** An Oh My Pi from before extensions could answer approvals: events without a prompt, no `resolveToolApproval`. */
	old?: boolean;
	sessionId?: string;
}

export function ompWindow(options: WindowOptions = {}) {
	const mode = options.mode ?? "always-ask";
	const hasUI = options.hasUI ?? true;
	const sessionId = options.sessionId ?? "session-1";
	const handlers = new Map<string, Handler[]>();
	const prompts: TerminalPrompt[] = [];
	const notes: string[] = [];
	const journal: { type: string; data: Record<string, unknown> }[] = [];
	let calls = 0;

	const ui = {
		select: (text: string, labels: string[], dialog?: { signal?: AbortSignal }) =>
			new Promise<string | undefined>(resolve => {
				const prompt: TerminalPrompt = { text, labels, closed: false, pick: label => resolve(label) };
				prompts.push(prompt);
				dialog?.signal?.addEventListener(
					"abort",
					() => {
						prompt.closed = true;
						resolve(undefined);
					},
					{ once: true },
				);
			}),
		notify: (text: string) => void notes.push(text),
		setStatus() {},
		setWidget() {},
	};

	const emit = async (event: { type: string }) => {
		for (const handler of handlers.get(event.type) ?? []) await handler(event as never, ctx as never);
	};
	const broker = new ApprovalBroker({
		hasHandlers: type => (handlers.get(type)?.length ?? 0) > 0,
		emit: event => emit(old(event)),
		records: () =>
			({
				ensureOnDisk: async () => {},
				flush: async () => {},
				appendCustomEntry: (type: string, data: Record<string, unknown>) => void journal.push({ type, data }),
			}) as never,
	});
	/** What 19.4.1 told extensions: that an approval is waiting, without its prompt or a way to answer. */
	const old = <T extends { type: string }>(event: T): T => {
		if (!options.old) return event;
		const { prompt: _prompt, approvalId: _id, answerable: _answerable, signal: _signal, by: _by, ...rest } = event as Record<string, unknown>;
		return rest as T;
	};

	const ctx = {
		hasUI,
		cwd: "/work/my-app",
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => sessionId },
		ui,
		...(options.old
			? {}
			: {
					resolveToolApproval: (approvalId: string, answer: unknown) => broker.resolve(approvalId, answer),
					getPendingToolApprovals: () => broker.list(),
				}),
	};

	const bash = { name: "bash", approval: "exec", formatApprovalDetails: (args: unknown) => [`Command: ${(args as { command: string }).command}`] } as never;

	/**
	 * The agent calls `bash`. Resolves with how the gate let it through (`ran` without asking, or the
	 * approval's outcome); rejects when the call is aborted while it waits.
	 */
	const run = async (command: string, call: { signal?: AbortSignal; safetyChecks?: boolean; grants?: boolean } = {}): Promise<"ran" | ApprovalOutcome> => {
		const args = { command };
		const gate = requiresApproval(bash, args, mode);
		if (!gate.required) return "ran";
		const toolCallId = `call-${++calls}`;
		const safetyChecks = call.safetyChecks ?? false;
		return requestApproval(hasUI ? (ui as never) : undefined, bash, args, {
			...(gate.reason ? { reason: gate.reason } : {}),
			sessionSubject: "bash",
			...(call.grants ? { grants: true } : {}),
			...(call.signal ? { signal: call.signal } : {}),
			broker: {
				broker,
				answerable: extensionAnswerable({ source: "mode" }, { hasUI, safetyChecks }),
				subject: { sessionId, approvalId: `approval-${calls}`, toolCallId, toolName: "bash", approvalMode: mode, safetyChecks, ...(gate.reason ? { reason: gate.reason } : {}) },
			},
		});
	};

	const pi = {
		pi: { settings: {} },
		typebox: { Type },
		registerTool() {},
		registerCommand() {},
		on: (event: string, handler: Handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
	};

	return { pi, ctx, ui, run, prompts, notes, journal, handlers };
}
