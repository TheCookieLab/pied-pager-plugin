/**
 * Everything one agent process runs for Pied Pager, created once per extension instance: host state,
 * this process's request book, the bridge to the computer's hub, and `/pager`.
 */
import { PagerCommands } from "./commands";
import { Bridge } from "./hub";
import { RequestBook } from "./requests";
import { HostState } from "./state";

export interface PagerRuntime {
	state: HostState;
	book: RequestBook;
	bridge: Bridge;
	commands: PagerCommands;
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

export function startRuntime(): RuntimeHandle {
	const ready = (async () => {
		const state = await HostState.open();
		const book = new RequestBook({ hostId: state.config.hostId, hostName: state.config.hostName });
		const bridge = await Bridge.create(state, book);
		return { state, book, bridge, commands: new PagerCommands(state, book, bridge) };
	})();
	let loaded: PagerRuntime | undefined;
	let failure: unknown;
	let shut = false;
	const stop = (runtime: PagerRuntime) => {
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
