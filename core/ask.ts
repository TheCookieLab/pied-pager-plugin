/**
 * The race behind every harness's `ask`, and behind an agent's own approval prompts: the terminal dialog
 * runs as usual while the question is published for paired phones and watches. Whichever answer comes
 * first wins. A device answer closes the terminal dialog (through the abort signal it was given, or
 * through `settleRemote` when the harness closes it itself); a terminal answer closes the request.
 */
import type { PermissionPrompt } from "./protocol";
import type { Question } from "./question";
import type { RemoteAnswer, RequestBook } from "./requests";

export interface AskRace<R> {
	book: RequestBook;
	question: Question;
	/** The agent's own approval prompt, when the race is over one rather than over a question. */
	permission?: PermissionPrompt;
	hostName: string;
	toolCallId: string;
	sessionId: string;
	/** Short project label: the session's working-directory name. */
	project: string;
	subagent: boolean;
	/** Milliseconds until the harness's own dialog submits by itself; undefined when it never does. */
	timeoutMs?: number;
	/** The tool call's own signal: aborting it cancels the request and the dialog. */
	signal?: AbortSignal;
	/** Run the terminal dialog. It must stop (resolve or reject) when `signal` aborts. */
	runLocal(signal: AbortSignal): Promise<R>;
	/** Whether the dialog's result means the user answered (or the timeout submitted), not a cancel or error. */
	answeredLocally(result: R): { timedOut: boolean } | undefined;
	/**
	 * For a harness that takes a device's answer itself (an approval prompt it settles): hand the answer
	 * over before it is accepted. False when the harness no longer takes it, which turns the device away.
	 */
	settleRemote?(answer: RemoteAnswer): boolean;
}

export type AskOutcome<R> = { kind: "local"; result: R } | { kind: "remote"; answer: RemoteAnswer };

export async function raceAsk<R>(options: AskRace<R>): Promise<AskOutcome<R>> {
	const { book, signal } = options;
	const dialog = new AbortController();
	const forwardAbort = () => dialog.abort(signal?.reason);
	if (signal?.aborted) forwardAbort();
	else signal?.addEventListener("abort", forwardAbort, { once: true });

	let remote: RemoteAnswer | undefined;
	let remoteWon!: (answer: RemoteAnswer) => void;
	const remotePromise = new Promise<RemoteAnswer>(resolve => (remoteWon = resolve));
	const request = book.publish(
		{
			question: options.question,
			...(options.permission ? { permission: options.permission } : {}),
			toolCallId: options.toolCallId,
			sessionId: options.sessionId,
			project: options.project,
			subagent: options.subagent,
			expiresAt: options.timeoutMs === undefined ? null : new Date(Date.now() + options.timeoutMs).toISOString(),
		},
		answer => {
			remote = answer;
			remoteWon(answer);
			dialog.abort(new Error("Answered on a paired device"));
		},
		options.settleRemote && (answer => options.settleRemote!(answer)),
	);

	const localRun = options.runLocal(dialog.signal);
	try {
		const outcome = await Promise.race([
			localRun.then(result => ({ kind: "local", result }) as const),
			remotePromise.then(answer => ({ kind: "remote", answer }) as const),
		]);
		// A device whose answer was accepted already holds a receipt saying so; honour it.
		if (remote) return { kind: "remote", answer: remote };
		if (outcome.kind === "remote") return outcome;
		const local = options.answeredLocally(outcome.result);
		if (local) book.close(request.requestId, "accepted", { kind: "local", hostName: options.hostName, timedOut: local.timedOut });
		else book.close(request.requestId, "cancelled");
		return outcome;
	} catch (error) {
		if (remote) return { kind: "remote", answer: remote };
		book.close(request.requestId, "cancelled");
		throw error;
	} finally {
		signal?.removeEventListener("abort", forwardAbort);
		// The aborted dialog rejects once a device won; nothing waits for it any more.
		localRun.catch(() => {});
	}
}
