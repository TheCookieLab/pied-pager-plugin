/**
 * Oh My Pi's own approval prompts, passed through to paired devices.
 *
 * Oh My Pi decides what needs approval (`tools.approvalMode`, `tools.approval.<tool>`) and shows its prompt
 * in the terminal exactly as before. Since 19.4.3 it also tells extensions about each prompt and lets one
 * answer it (`tool_approval_requested`, `ctx.resolveToolApproval`). This file is that listener: it publishes
 * the prompt's own text and choices for paired phones and watches and hands the first device answer back.
 * It never raises a prompt, hides one or changes what a choice does. On an Oh My Pi without the hook, and
 * for the prompts only the terminal may answer, nothing is published and the terminal flow is untouched.
 */
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ExtensionContext,
	ToolApprovalRequestedEvent,
	ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { raceAsk } from "../core/ask";
import { permissionPrompt, permissionQuestion } from "../core/permission";
import type { PermissionChoice } from "../core/protocol";
import type { RequestBook } from "../core/requests";

export interface ApprovalDeps {
	/** The book requests go into; undefined while the extension is still starting. */
	book(): RequestBook | undefined;
	/** Settles once the book exists, so a prompt raised during startup still reaches devices. */
	ready: Promise<unknown>;
	hostName(): string;
	/** Called before a prompt is published, so the bridge is running by then. */
	ensureStarted?(): void;
	/** A device answered: the terminal prompt has closed. */
	onRemoteAnswer?(answer: { choice: PermissionChoice; deviceId: string; deviceName: string; tool: string; sessionId: string; project: string }, ctx: ExtensionContext): void;
}

/** Whether this Oh My Pi window lets an extension answer its approval prompts: 19.4.3 or newer, with a terminal. */
export function passesApprovals(ctx: Pick<ExtensionContext, "hasUI"> & { resolveToolApproval?: unknown }): boolean {
	return ctx.hasUI === true && typeof ctx.resolveToolApproval === "function";
}

interface OfferedChoice {
	choice: PermissionChoice;
	answer: ExtensionApprovalAnswer;
}

/**
 * The prompt's choices in the terminal dialog's order: what it can remember (for this session, then for
 * good), this call only, the whole session, and Deny. Labels are Oh My Pi's own.
 */
export function approvalChoices(prompt: Pick<ExtensionApprovalPrompt, "session" | "grants">): OfferedChoice[] {
	const grants = prompt.grants ?? [];
	const offered: OfferedChoice[] = [];
	for (const grant of grants) {
		offered.push({ choice: { id: `grant:${grant.scope}`, label: grant.label, role: "approve", lasting: true }, answer: { grant: grant.scope, always: false } });
	}
	for (const grant of grants) {
		offered.push({
			choice: { id: `grant:${grant.scope}:always`, label: grant.alwaysLabel, role: "approve", lasting: true },
			answer: { grant: grant.scope, always: true },
		});
	}
	offered.push({ choice: { id: "once", label: grants.length > 0 ? "Approve Once" : "Approve", role: "approve", lasting: false }, answer: "once" });
	if (prompt.session) offered.push({ choice: { id: "session", label: prompt.session, role: "approve", lasting: true }, answer: "session" });
	offered.push({ choice: { id: "deny", label: "Deny", role: "deny", lasting: false }, answer: "deny" });
	return offered;
}

type Resolution = Pick<ToolApprovalResolvedEvent, "approved" | "by" | "reason">;

/** What the context of an Oh My Pi new enough for this offers; older ones lack both. */
type ApprovalContext = ExtensionContext & {
	resolveToolApproval?: (approvalId: string, answer: ExtensionApprovalAnswer) => boolean;
	getPendingToolApprovals?: () => ToolApprovalRequestedEvent[];
};

export function passApprovals(pi: Pick<ExtensionAPI, "on">, deps: ApprovalDeps): void {
	/** The terminal's side of each open race: settled by `tool_approval_resolved`. */
	const open = new Map<string, (resolution: Resolution | undefined) => void>();

	const race = async (event: ToolApprovalRequestedEvent, ctx: ApprovalContext, book: RequestBook) => {
		const resolve = ctx.resolveToolApproval!;
		const offered = approvalChoices(event.prompt);
		const prompt = permissionPrompt({
			tool: event.toolName,
			text: event.prompt.full,
			...(event.reason ? { reason: event.reason } : {}),
			choices: offered.map(entry => entry.choice),
		});
		const sessionId = event.sessionId || ctx.sessionManager.getSessionId();
		const project = path.basename(ctx.cwd) || ctx.cwd;
		deps.ensureStarted?.();
		const outcome = await raceAsk<Resolution | undefined>({
			book,
			question: permissionQuestion(prompt),
			permission: prompt,
			hostName: deps.hostName(),
			toolCallId: event.toolCallId,
			sessionId,
			project,
			subagent: ctx.agent?.kind === "sub",
			signal: event.signal,
			// Oh My Pi runs its own dialog; this side only waits to hear how it ended.
			runLocal: signal =>
				new Promise<Resolution | undefined>(done => {
					const finish = (resolution: Resolution | undefined) => {
						open.delete(event.approvalId);
						done(resolution);
					};
					if (signal.aborted) return finish(undefined);
					open.set(event.approvalId, finish);
					signal.addEventListener("abort", () => finish(undefined), { once: true });
				}),
			// Approved or denied at the terminal counts as answered there; an abort or an error withdraws it.
			answeredLocally: resolution => (resolution && resolution.by === "local" && (resolution.approved || resolution.reason === "denied by user") ? { timedOut: false } : undefined),
			settleRemote: answer => {
				const picked = offered.find(entry => entry.choice.id === answer.data.choice);
				return picked !== undefined && resolve(event.approvalId, picked.answer);
			},
		});
		if (outcome.kind !== "remote") return;
		const picked = offered.find(entry => entry.choice.id === outcome.answer.data.choice);
		if (!picked) return;
		deps.onRemoteAnswer?.(
			{ choice: picked.choice, deviceId: outcome.answer.device.deviceId, deviceName: outcome.answer.device.name, tool: event.toolName, sessionId, project },
			ctx,
		);
	};

	pi.on("tool_approval_requested", (event: ToolApprovalRequestedEvent, ctx: ApprovalContext) => {
		// An older Oh My Pi announces approvals without their prompt and takes no answer; some prompts
		// (provider safety checks, restricted folders, no terminal) only the terminal may answer.
		if (typeof event.approvalId !== "string" || !event.prompt || event.answerable !== true || !passesApprovals(ctx)) return;
		const start = (book: RequestBook) => void race(event, ctx, book).catch(() => {});
		const book = deps.book();
		if (book) return start(book);
		// Still starting: publish once the book exists, if the prompt is still waiting by then. Never awaited
		// here, since Oh My Pi opens its dialog only after this handler returns.
		void deps.ready.then(
			() => {
				const late = deps.book();
				if (late && ctx.getPendingToolApprovals?.().some(pending => pending.approvalId === event.approvalId)) start(late);
			},
			() => {},
		);
	});

	pi.on("tool_approval_resolved", (event: ToolApprovalResolvedEvent) => {
		open.get(event.approvalId)?.({ approved: event.approved, by: event.by, ...(event.reason ? { reason: event.reason } : {}) });
	});
}
