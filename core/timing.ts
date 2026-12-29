/**
 * The few waits Pied Pager makes on purpose. Production uses {@link DEFAULT_TIMING}; tests pass shorter
 * ones so they never sit through a real second.
 */
export interface Timing {
	/** How often `/pager pair` checks whether a device has paired (pairing may happen in another window). */
	pairPollMs: number;
	/** How long a follower waits for the leader's welcome before deciding the leader is too old to send one. */
	welcomeWaitMs: number;
	/** Quiet time after the last closed question before the badge is settled, so a burst sends one push. */
	badgeDebounceMs: number;
	/** How often the window serving devices checks the `listen` setting and this computer's addresses. */
	listenCheckMs: number;
	/** How long a window a device started has to take its first prompt before the start counts as failed. */
	launchWaitMs: number;
	/** How long `/pager try` waits for an answer to its practice question before putting it away. */
	practiceMs: number;
}

export const DEFAULT_TIMING: Timing = {
	pairPollMs: 250,
	welcomeWaitMs: 1000,
	badgeDebounceMs: 750,
	listenCheckMs: 2000,
	launchWaitMs: 30_000,
	practiceMs: 5 * 60_000,
};

export function timing(overrides: Partial<Timing> = {}): Timing {
	return { ...DEFAULT_TIMING, ...overrides };
}
