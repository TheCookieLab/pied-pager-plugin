/**
 * Pied Pager's end-to-end suite, run by hand from a source checkout (it isn't part of the gate: two of its
 * stages talk to real services, one needs a person holding a phone).
 *
 *   bun run e2e                      host + relay (staging): automatic, nobody needs a phone
 *   bun run e2e host                 a throwaway computer and a simulated iPhone, every scenario and attack
 *   bun run e2e relay [production]   the push relay through the plugin's own client; staging unless named
 *   bun run e2e devices [ids…]       your real paired iPhone and Watch, through this computer's Pied Pager;
 *                                    answer on the device (same as /pager debug run inside an agent window)
 *
 * PIED_PAGER_RELAY_URL picks another relay for `relay`. Production has to be named on the command line.
 */
import { Bridge } from "../core/hub";
import { RequestBook } from "../core/requests";
import { HostState } from "../core/state";
import { runScenarios, summary } from "../dev/runner";
import { pickScenarios, SCENARIOS } from "../dev/scenarios";
import { type Check, hostStage, PRODUCTION_RELAY, relayStage, STAGING_RELAY } from "../dev/stages";

const [stage = "auto", ...rest] = process.argv.slice(2);

function report(title: string, checks: Check[]): boolean {
	console.log(`\n${title}`);
	for (const c of checks) console.log(`  ${c.ok ? "✅" : "❌"} ${c.name}${c.detail && !c.ok ? `  (${c.detail})` : ""}`);
	return checks.every(c => c.ok);
}

async function host(): Promise<boolean> {
	console.log("🧪 host: a throwaway computer on loopback and a simulated iPhone");
	const { scenarios, checks } = await hostStage({ log: line => console.log(`  ${line}`) });
	console.log(summary(scenarios).map(line => `  ${line}`).join("\n"));
	const ok = report("Protocol and privacy checks", checks);
	return ok && scenarios.every(r => r.passed);
}

async function relay(target?: string): Promise<boolean> {
	const url = target === "production" ? PRODUCTION_RELAY : target?.startsWith("https://") ? target : process.env.PIED_PAGER_RELAY_URL || STAGING_RELAY;
	if (url.replace(/\/$/, "") === PRODUCTION_RELAY && target !== "production") {
		console.error("🛑 That's the production relay. Name it on purpose: bun run e2e relay production");
		return false;
	}
	console.log(`🧪 relay: ${url}`);
	return report("Relay checks", await relayStage(url));
}

async function devices(ids: string[]): Promise<boolean> {
	const state = await HostState.open();
	const paired = state.devices();
	if (paired.length === 0) {
		console.error("🧪 Nothing is paired with this computer. Run /pager pair in an agent window first.");
		return false;
	}
	const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
	// Leads when no agent window is open, else joins the one that serves devices, like any agent window.
	const bridge = await Bridge.create(state, book);
	await bridge.start();
	const stop = new AbortController();
	process.once("SIGINT", () => stop.abort());
	try {
		if (bridge.urls().length === 0) {
			console.error(`🧪 Devices can't reach this computer: ${JSON.stringify(bridge.status())}`);
			return false;
		}
		console.log(`🧪 Asking ${paired.map(d => d.name).join(", ")}. Answer on the phone or the watch; each question says what to pick. Ctrl-C ends the run.`);
		const results = await runScenarios(pickScenarios(ids), { book, hostName: state.config.hostName, log: line => console.log(line), signal: stop.signal });
		console.log(summary(results).join("\n"));
		return results.every(r => r.passed || r.outcome.kind === "skipped");
	} finally {
		book.endAll();
		bridge.stop();
	}
}

let ok: boolean;
switch (stage) {
	case "auto":
		ok = (await host()) && (await relay());
		break;
	case "host":
		ok = await host();
		break;
	case "relay":
		ok = await relay(rest[0]);
		break;
	case "devices":
		ok = await devices(rest);
		break;
	case "list":
		for (const s of SCENARIOS) console.log(`${s.id.padEnd(8)} ${s.title}`);
		ok = true;
		break;
	default:
		console.error("usage: bun run e2e [host | relay [production] | devices [ids…] | list]");
		ok = false;
}
process.exit(ok ? 0 : 1);
