/**
 * Pied Pager adapter for Pi (the pi coding agent).
 *
 * Adds an `ask` tool: questions show in the terminal and on the phones and watches paired with this
 * computer, and the first answer wins. `/pager` pairs, lists and revokes devices. Every Pi and Oh My Pi
 * window on the computer shares one set of paired devices.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PAGER_USAGE, pagerCompletions } from "../core/commands";
import { type RuntimeHandle, startRuntime } from "../core/runtime";
import { createAskTool } from "./ask";
import { piPagerUI } from "./ui";

const STATUS_KEY = "pied-pager";

export default function piedPager(pi: ExtensionAPI): void {
	// Pi may load extensions without starting a session (`pi --list-models`, …), so nothing starts
	// until a session, tool or command needs it. Pi makes a fresh instance for each session it replaces.
	let handle: RuntimeHandle | undefined;
	const runtime = () => (handle ??= startRuntime());

	pi.registerTool(
		createAskTool({
			book: () => handle?.current()?.book,
			hostName: () => handle?.current()?.state.config.hostName ?? "this computer",
			ensureStarted: () => void handle?.current()?.bridge.start().catch(() => {}),
			onRemoteAnswer: (deviceName, ctx) => ctx.ui.notify(`📟 Answered on ${deviceName}`, "info"),
		}),
	);

	pi.registerCommand("pager", {
		description: "Answer questions from a phone or watch: pair, devices, revoke, status",
		getArgumentCompletions: prefix => pagerCompletions(prefix, handle?.current()?.state.devices() ?? []),
		handler: async (args, ctx) => {
			const current = runtime();
			try {
				const { commands } = await current.ready;
				await commands.run(args, { ui: piPagerUI(ctx) });
			} catch (error) {
				ctx.ui.notify(current.failureText() ?? `${error instanceof Error ? error.message : String(error)}\n${PAGER_USAGE}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// Print and JSON runs have nobody to answer, so they never serve devices.
		if (!ctx.hasUI) return;
		const current = runtime();
		try {
			const { bridge, state } = await current.ready;
			// Serve devices only once something is paired; until then `/pager pair` starts the bridge.
			if (state.devices().length > 0) await bridge.start();
		} catch {
			ctx.ui.setStatus(STATUS_KEY, "pager: off");
		}
	});
	pi.on("session_shutdown", () => {
		handle?.shutdown();
		handle = undefined;
	});
}
