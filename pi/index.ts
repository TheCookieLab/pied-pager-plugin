/**
 * Pied Pager adapter for Pi (the pi coding agent).
 *
 * Adds an `ask` tool: questions show in the terminal and on the phones and watches paired with this
 * computer, and the first answer wins. `/pager` pairs, lists and unpairs devices. Every Pi and Oh My Pi
 * window on the computer shares one set of paired devices.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { answeredOnMessage, pagerCompletions, projectNames, snagMessage, welcomeMessage } from "../core/commands";
import { type RuntimeHandle, startRuntime } from "../core/runtime";
import { followSteps } from "../core/sudo";
import type { Updater } from "../core/update";
import { createAskTool } from "./ask";
import { piWindow, registerFollowTool, trackFollow } from "./follow";
import { piSummarizer, trackSessions } from "./sessions";
import { piPagerUI } from "./ui";

const STATUS_KEY = "pied-pager";
/** How long after a window starts it asks npm for a new version, so startup itself stays quick. */
const UPDATE_CHECK_DELAY_MS = 5_000;

function checkForUpdate(updater: Updater, ctx: ExtensionContext): void {
	const timer = setTimeout(() => void updater.onStart((text, level) => ctx.ui.notify(text, level)), UPDATE_CHECK_DELAY_MS);
	timer.unref?.();
}

export default function piedPager(pi: ExtensionAPI): void {
	// Pi may load extensions without starting a session (`pi --list-models`, …), so nothing starts
	// until a session, tool or command needs it. Pi makes a fresh instance for each session it replaces.
	let handle: RuntimeHandle | undefined;
	// The latest session context, for summary calls made after its event handler returned.
	let latest: ExtensionContext | undefined;
	const runtime = () => (handle ??= startRuntime({ harness: "pi", summarize: piSummarizer(() => latest), notify: text => latest?.ui.notify(text, "info") }));

	pi.registerTool(
		createAskTool({
			book: () => handle?.current()?.book,
			hostName: () => handle?.current()?.state.config.hostName ?? "this computer",
			ensureStarted: () => void handle?.current()?.bridge.start().catch(() => {}),
			devices: () => {
				const current = handle?.current();
				return { names: current?.state.devices().map(device => device.name) ?? [], reach: current?.bridge.reach() ?? "unknown" };
			},
			onRemoteAnswer: (deviceName, ctx) => ctx.ui.notify(answeredOnMessage(deviceName), "info"),
		}),
	);

	registerFollowTool(pi, runtime);

	pi.registerCommand("pager", {
		description: "Answer your agent's questions from your iPhone and Apple Watch (pair, devices, status, push)",
		getArgumentCompletions: prefix => pagerCompletions(prefix, handle?.current()?.state.devices() ?? [], undefined, projectNames(handle?.current()?.state.home)),
		handler: async (args, ctx) => {
			const current = runtime();
			try {
				const { commands } = await current.ready;
				await commands.run(args, { ui: piPagerUI(ctx), window: piWindow(pi, ctx) });
			} catch (error) {
				ctx.ui.notify(current.failureText() ?? snagMessage(error), "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		// Print and JSON runs have nobody to answer, so they never serve devices.
		if (!ctx.hasUI) return;
		const current = runtime();
		try {
			const { bridge, state, updater } = await current.ready;
			checkForUpdate(updater, ctx);
			// The first window on a computer with nothing paired says where to begin, once.
			const welcome = welcomeMessage(state);
			if (welcome) ctx.ui.notify(welcome, "info");
			// Serve devices only once something is paired; until then `/pager pair` starts the bridge.
			if (state.devices().length > 0) await bridge.start();
			const status = bridge.status();
			// A missing install: say so where the user looks, since retrying cannot fix it.
			if (status.role === "offline" && status.error) ctx.ui.setStatus(STATUS_KEY, "📟 pager off · /pager status");
		} catch {
			ctx.ui.setStatus(STATUS_KEY, "📟 pager off · /pager status");
		}
	});
	pi.on("session_shutdown", () => {
		handle?.shutdown();
		handle = undefined;
	});
	// After the handlers above, so they run first on each event.
	trackFollow(pi, runtime);
	trackSessions(pi, runtime, ctx => (latest = ctx));
	followSteps(pi);
}
