/**
 * Pied Pager adapter for Oh My Pi.
 *
 * While an `ask` dialog is open in the terminal, the question also goes to the phones and watches
 * paired with this computer; the first answer wins. `/pager` pairs, lists and revokes devices.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { askTimeoutMs } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { answeredOnMessage, pagerCompletions, snagMessage } from "../core/commands";
import { startRuntime } from "../core/runtime";
import { createAskTool } from "./ask";
import { ompSummarizer, trackSessions } from "./sessions";
import { ompPagerUI } from "./ui";

const STATUS_KEY = "pied-pager";

export default function piedPager(pi: ExtensionAPI): void {
	// State and the bridge are async to create; tools and commands register synchronously and wait.
	// The latest main-session context, for summary calls made after its event handler returned.
	let latest: ExtensionContext | undefined;
	const runtime = startRuntime({ summarize: ompSummarizer(() => latest) });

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

	pi.registerCommand("pager", {
		description: "Answer your agent's questions from your iPhone and Apple Watch (pair, devices, status, push)",
		getArgumentCompletions: prefix => pagerCompletions(prefix, runtime.current()?.state.devices() ?? []),
		handler: async (args, ctx) => {
			try {
				const { commands } = await runtime.ready;
				await commands.run(args, { ui: ompPagerUI(ctx) });
			} catch (error) {
				ctx.ui.notify(runtime.failureText() ?? snagMessage(error), "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		syncSession(ctx);
		try {
			const { bridge, state } = await runtime.ready;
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
	trackSessions(pi, runtime, ctx => (latest = ctx));
}
