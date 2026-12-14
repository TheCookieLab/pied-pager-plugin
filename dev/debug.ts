/**
 * `/pager debug`: the end-to-end suite from inside an agent window, against your real paired iPhone and
 * Apple Watch. Questions go out exactly as an agent's `ask` sends them (push banners included, through
 * whichever relay each device signed up with), you answer on the device, and the run checks what came back.
 *
 * Only in a source checkout with PIED_PAGER_DEBUG=1: `dev/` isn't in the npm package, and `/pager`
 * doesn't mention `debug` unless the variable is set.
 */
import type { PagerUI } from "../core/commands";
import type { Bridge } from "../core/hub";
import type { RequestBook } from "../core/requests";
import type { HostState } from "../core/state";
import { runScenarios, summary } from "./runner";
import { adHocScenario, pickScenarios, SCENARIOS, type Scenario, splitArgs } from "./scenarios";

const PANEL = "pied-pager-debug";

export interface DebugContext {
	state: HostState;
	book: RequestBook;
	bridge: Pick<Bridge, "start" | "status">;
	ui: PagerUI;
}

export const DEBUG_USAGE = [
	"🧪 Pied Pager end-to-end tests: questions go to your paired devices for real; answer them there.",
	"",
	"  /pager debug run [all | <id> …]         Run the suite (or some of it), one question at a time",
	'  /pager debug ask "Question?" "a*,b,c"   Ask your own: star the option you\'ll pick',
	"  /pager debug stop                       End the run",
	"",
	"Scenarios:",
	...SCENARIOS.map(s => `  ${s.id.padEnd(8)} ${s.title}`),
	"",
	"Each question says what to pick. Banners use your devices' own relay sign-up, like any question.",
].join("\n");

let current: { stop: AbortController; label: string } | undefined;

/** Ends the run, if there is one. `/pager` calls it when the window's session shuts down. */
export function stopDebug(): void {
	current?.stop.abort();
}

export async function runDebug(args: string, ctx: DebugContext): Promise<void> {
	const [sub = "help", ...rest] = splitArgs(args);
	switch (sub.toLowerCase()) {
		case "run":
			return start(pickScenarios(rest), ctx, rest.length === 0 ? "the whole suite" : rest.join(", "));
		case "ask":
			return start([adHocScenario(rest)], ctx, "your question");
		case "stop":
			if (!current) ctx.ui.notify("🧪 Nothing is running.", "info");
			else current.stop.abort();
			return;
		default:
			ctx.ui.notify(DEBUG_USAGE, "info");
	}
}

async function start(scenarios: Scenario[], ctx: DebugContext, label: string): Promise<void> {
	if (current) {
		ctx.ui.notify(`🧪 Already running ${current.label}. /pager debug stop ends it.`, "warning");
		return;
	}
	const devices = ctx.state.devices();
	if (devices.length === 0) {
		ctx.ui.notify("🧪 Nothing is paired, so there's nobody to ask. /pager pair first.", "warning");
		return;
	}
	await ctx.bridge.start();
	const status = ctx.bridge.status();
	if (status.role === "offline" || status.urls.length === 0) {
		ctx.ui.notify("🧪 Your devices can't reach this computer right now. /pager status shows why.", "warning");
		return;
	}
	const stop = new AbortController();
	current = { stop, label };
	const lines: string[] = [];
	const log = (line: string) => {
		lines.push(line);
		ctx.ui.setPanel(PANEL, ["🧪 Pied Pager end-to-end run · /pager debug stop to end it", "", ...lines.slice(-12), ""]);
	};
	log(`Asking ${devices.map(d => d.name).join(", ")}: ${label}. Answer on the phone or the watch.`);
	// The command returns at once; the run reports as it goes, so the window stays usable.
	void runScenarios(scenarios, { book: ctx.book, hostName: ctx.state.config.hostName, log, signal: stop.signal })
		.then(results => ctx.ui.notify(summary(results).join("\n"), results.every(r => r.passed) ? "info" : "warning"))
		.catch(error => ctx.ui.notify(`🧪 The run hit a snag: ${error instanceof Error ? error.message : String(error)}`, "error"))
		.finally(() => {
			current = undefined;
			ctx.ui.setPanel(PANEL, undefined);
		});
}
