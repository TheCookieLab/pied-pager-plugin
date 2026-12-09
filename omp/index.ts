/**
 * Pied Pager adapter for Oh My Pi.
 *
 * While an `ask` dialog is open in the terminal, the question also goes to the phones and watches
 * paired with this computer; the first answer wins. `/pager` pairs, lists and revokes devices.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { askTimeoutMs } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { PAGER_USAGE, pagerCompletions } from "../core/commands";
import { startRuntime } from "../core/runtime";
import { createAskTool } from "./ask";
import { ompPagerUI } from "./ui";

const STATUS_KEY = "pied-pager";

export default function piedPager(pi: ExtensionAPI): void {
	// State and the bridge are async to create; tools and commands register synchronously and wait.
	const runtime = startRuntime();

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
			onRemoteAnswer: (deviceName, ctx) => ctx.ui.notify(`Answered on ${deviceName}`, "info"),
		}),
	);

	pi.registerCommand("pager", {
		description: "Answer questions from a phone or watch: pair, devices, revoke, status",
		getArgumentCompletions: prefix => pagerCompletions(prefix, runtime.current()?.state.devices() ?? []),
		handler: async (args, ctx) => {
			try {
				const { commands } = await runtime.ready;
				await commands.run(args, { ui: ompPagerUI(ctx) });
			} catch (error) {
				ctx.ui.notify(runtime.failureText() ?? `${error instanceof Error ? error.message : String(error)}\n${PAGER_USAGE}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		syncSession(ctx);
		try {
			const { bridge, state } = await runtime.ready;
			// Serve devices only once something is paired; until then `/pager pair` starts the bridge.
			if (state.devices().length > 0) await bridge.start();
		} catch {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, "pager: off");
		}
	});
	for (const event of ["session_switch", "session_branch", "session_tree", "session_clear"] as const) {
		pi.on(event as "session_switch", (_event, ctx) => syncSession(ctx));
	}
	pi.on("session_shutdown", () => runtime.shutdown());
}
