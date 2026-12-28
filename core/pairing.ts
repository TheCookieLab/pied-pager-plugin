/**
 * Who may try a pairing code, and how often. A wrong code counts only against the address it came from, so
 * someone else on the network can't use up a code the owner is about to scan. Guessing stays hopeless: a code
 * is one of 31^8 (about 850 billion) and lives ten minutes, which leaves one address about a hundred tries.
 */

/** Wrong codes one address may send per window. */
export const PAIRING_TRIES = 10;
export const PAIRING_WINDOW_MS = 60_000;

export class PairingThrottle {
	private readonly misses = new Map<string, { count: number; until: number }>();

	/** How long `address` must wait before its next try, in milliseconds; 0 when it may try now. */
	waitMs(address: string, now = Date.now()): number {
		const seen = this.misses.get(address);
		if (!seen || seen.until <= now) return 0;
		return seen.count < PAIRING_TRIES ? 0 : seen.until - now;
	}

	/** `address` sent a code that doesn't work. */
	missed(address: string, now = Date.now()): void {
		// Windows that ended go here, so the map holds only addresses that guessed in the last minute.
		for (const [other, seen] of this.misses) if (seen.until <= now) this.misses.delete(other);
		const seen = this.misses.get(address);
		if (seen) seen.count++;
		else this.misses.set(address, { count: 1, until: now + PAIRING_WINDOW_MS });
	}
}
