/**
 * Everything one agent process runs for Pied Pager, created once per extension instance: host state,
 * this process's request book, the bridge to the computer's hub, and `/pager`.
 */
import { PagerCommands } from "./commands";
import { Bridge } from "./hub";
import { RequestBook } from "./requests";
import { SessionStore, type Summarize, SessionTracker } from "./sessions";
import { HostState } from "./state";
import { type Harness, Updater } from "./update";

export interface PagerRuntime {
	state: HostState;
	book: RequestBook;
	bridge: Bridge;
	commands: PagerCommands;
	/** This process's main session, as devices list it. */
	sessions: SessionTracker;
	/** Keeps the npm install current. */
	updater: Updater;
}

export interface RuntimeOptions {
	/** Which agent runs this, for updating through its own CLI. */
	harness: Harness;
	/** The small model call for summaries, when the harness has one right now. */
	summarize?: (state: HostState) => Summarize | undefined;
}

export interface RuntimeHandle {
	/** Settles once state and the bridge exist. Starting is async; tools and commands wait for it. */
	readonly ready: Promise<PagerRuntime>;
	/** The runtime once ready; undefined while starting or after a failed start. */
	current(): PagerRuntime | undefined;
	/** Why starting failed, as a sentence for the user; undefined unless it did. */
	failureText(): string | undefined;
	/** End every open request and stop serving. Safe to call more than once, or before ready. */
	shutdown(): void;
}

export function startRuntime(options: RuntimeOptions): RuntimeHandle {
	const ready = (async () => {
		const state = await HostState.open();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const sessions = new SessionTracker({
			store: new SessionStore(state.home),
			auditHome: state.home,
			summarize: () => options.summarize?.(state),
			summariesOn: () => state.summariesOn(),
			backfill: () => state.devices().length > 0,
			finishBannerSeconds: () => state.finishBannerSeconds(),
		});
		// A session waits while one of its questions is open.
		book.subscribe(request => sessions.question(request.origin.sessionId, request.requestId, request.state === "open"));
		const bridge = await Bridge.create(state, book, { sessions });
		const updater = new Updater({ harness: options.harness, home: state.home, mode: () => state.updatesMode() });
		return { state, book, bridge, commands: new PagerCommands(state, book, bridge, {}, updater), sessions, updater };
	})();
	let loaded: PagerRuntime | undefined;
	let failure: unknown;
	let shut = false;
	const stop = (runtime: PagerRuntime) => {
		// The session ends first, so the hub hears it while this process is still connected.
		runtime.sessions.end();
		runtime.book.endAll();
		runtime.commands.dispose();
		runtime.bridge.stop();
	};
	ready.then(
		value => {
			loaded = value;
			// Shut down while still starting: stop as soon as there is something to stop.
			if (shut) stop(value);
		},
		error => (failure = error),
	);
	return {
		ready,
		current: () => (shut ? undefined : loaded),
		failureText: () =>
			failure === undefined ? undefined : `😵 Pied Pager couldn't start: ${failure instanceof Error ? failure.message : String(failure)}\nQuestions still work right here in the terminal; they just won't reach your devices. Restarting this window tries again.`,
		shutdown: () => {
			if (shut) return;
			shut = true;
			if (loaded) stop(loaded);
		},
	};
}
