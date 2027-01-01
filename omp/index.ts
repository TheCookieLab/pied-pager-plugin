/**
 * Pied Pager adapter for Oh My Pi.
 *
 * While an `ask` dialog is open in the terminal, the question also goes to the phones and watches
 * paired with this computer; the first answer wins. Oh My Pi's own approval prompts travel the same way.
 * `/pager` pairs, lists and unpairs devices.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { askTimeoutMs } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { answeredOnMessage, approvalAnsweredMessage, pagerCompletions, projectNames, snagMessage, welcomeMessage } from "../core/commands";
import { appendAudit } from "../core/prompts";
import { startRuntime } from "../core/runtime";
import { followSteps } from "../core/sudo";
import type { Updater } from "../core/update";
import { passApprovals, passesApprovals } from "./approvals";
import { createAskTool } from "./ask";
import { ompWindow, registerFollowTool, trackFollow } from "./follow";
import { ompSummarizer, trackSessions } from "./sessions";
import { ompPagerUI } from "./ui";

const STATUS_KEY = "pied-pager";
/** How long after a window starts it asks npm for a new version, so startup itself stays quick. */
const UPDATE_CHECK_DELAY_MS = 5_000;

function checkForUpdate(updater: Updater, ctx: ExtensionContext): void {
	const timer = setTimeout(() => void updater.onStart((text, level) => ctx.ui.notify(text, level)), UPDATE_CHECK_DELAY_MS);
	timer.unref?.();
}

export default function piedPager(pi: ExtensionAPI): void {
	// State and the bridge are async to create; tools and commands register synchronously and wait.
	// The latest main-session context, for summary calls made after its event handler returned.
	let latest: ExtensionContext | undefined;
	const runtime = startRuntime({ harness: "omp", summarize: ompSummarizer(() => latest), notify: text => latest?.ui.notify(text, "info") });

	let currentSession: string | undefined;
	/** End the previous session's requests when the session changed (switch, branch, tree move, clear). */
	const syncSession = (ctx: ExtensionContext) => {
		const id = ctx.sessionManager.getSessionId();
		if (currentSession && currentSession !== id) runtime.current()?.book.endSession(currentSession);
		currentSession = id;
	};

	const configuredTimeoutMs = (): number | undefined => {
		try {
			return askTimeoutMs(pi.pi.settings as never);
		} catch {
			const seconds = runtime.current()?.state.config.answerWindowSeconds ?? 0;
			return seconds > 0 ? seconds * 1000 : undefined;
		}
	};

	// Until state has loaded, `ask` is OMP's own dialog alone.
	pi.registerTool(
		createAskTool({
			book: () => runtime.current()?.book,
			hostName: () => runtime.current()?.state.config.hostName ?? "this computer",
			timeoutMs: configuredTimeoutMs,
			ensureStarted: () => void runtime.current()?.bridge.start().catch(() => {}),
			onRemoteAnswer: (deviceName, ctx) => ctx.ui.notify(answeredOnMessage(deviceName), "info"),
		}),
	);

	// Oh My Pi's approval prompts (`tools.approvalMode`), mirrored to devices. Nothing here asks for one.
	passApprovals(pi, {
		book: () => runtime.current()?.book,
		ready: runtime.ready,
		hostName: () => runtime.current()?.state.config.hostName ?? "this computer",
		ensureStarted: () => void runtime.current()?.bridge.start().catch(() => {}),
		onRemoteAnswer: (answer, ctx) => {
			ctx.ui.notify(approvalAnsweredMessage(answer.choice, answer.deviceName), "info");
			const home = runtime.current()?.state.home;
			if (!home) return;
			// Which tool and which choice, never what the tool was about to do.
			appendAudit(home, {
				at: new Date().toISOString(),
				kind: "approval",
				deviceId: answer.deviceId,
				device: answer.deviceName,
				sessionId: answer.sessionId,
				project: answer.project,
				tool: answer.tool,
				choice: answer.choice.label,
				outcome: answer.choice.role === "deny" ? "denied" : "approved",
			});
		},
	});

	registerFollowTool(pi, runtime);

	pi.registerCommand("pager", {
		description: "Answer your agent's questions from your iPhone and Apple Watch (pair, devices, status, push)",
		getArgumentCompletions: prefix => pagerCompletions(prefix, runtime.current()?.state.devices() ?? [], undefined, projectNames(runtime.current()?.state.home)),
		handler: async (args, ctx) => {
			try {
				const { commands } = await runtime.ready;
				await commands.run(args, { ui: ompPagerUI(ctx), window: ompWindow(pi, ctx) });
			} catch (error) {
				ctx.ui.notify(runtime.failureText() ?? snagMessage(error), "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		syncSession(ctx);
		try {
			const { bridge, state, updater } = await runtime.ready;
			// Devices hear whether this window's prompts can be answered from them (Oh My Pi 19.4.3 or newer).
			bridge.setApprovals(passesApprovals(ctx));
			// Look for a new version once the window has settled; never in print or JSON runs.
			if (ctx.hasUI) checkForUpdate(updater, ctx);
			// The first window on a computer with nothing paired says where to begin, once.
			const welcome = ctx.hasUI ? welcomeMessage(state) : undefined;
			if (welcome) ctx.ui.notify(welcome, "info");
			// Serve devices only once something is paired; until then `/pager pair` starts the bridge.
			if (state.devices().length > 0) await bridge.start();
			const status = bridge.status();
			// A missing install: say so where the user looks, since retrying cannot fix it.
			if (ctx.hasUI && status.role === "offline" && status.error) ctx.ui.setStatus(STATUS_KEY, "📟 pager off · /pager status");
		} catch {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, "📟 pager off · /pager status");
		}
	});
	for (const event of ["session_switch", "session_branch", "session_tree", "session_clear"] as const) {
		pi.on(event as "session_switch", (_event, ctx) => syncSession(ctx));
	}
	pi.on("session_shutdown", () => runtime.shutdown());
	// After the handlers above, so they run first on each event.
	trackFollow(pi, runtime);
	trackSessions(pi, runtime, ctx => (latest = ctx));
	followSteps(pi);
}
