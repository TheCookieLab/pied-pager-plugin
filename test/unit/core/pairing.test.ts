import { describe, expect, test } from "bun:test";
import { PAIRING_TRIES, PAIRING_WINDOW_MS, PairingThrottle } from "../../../core/pairing";

describe("pairing throttle", () => {
	test("an address waits out its minute after ten wrong codes, and nobody else does", () => {
		const throttle = new PairingThrottle();
		for (let miss = 0; miss < PAIRING_TRIES; miss++) {
			expect(throttle.waitMs("192.168.1.66", 1000)).toBe(0);
			throttle.missed("192.168.1.66", 1000);
		}
		expect(throttle.waitMs("192.168.1.66", 11_000)).toBe(PAIRING_WINDOW_MS - 10_000);
		expect(throttle.waitMs("192.168.1.5", 11_000)).toBe(0);
		expect(throttle.waitMs("192.168.1.66", 1000 + PAIRING_WINDOW_MS)).toBe(0);
		throttle.missed("192.168.1.66", 1000 + PAIRING_WINDOW_MS);
		expect(throttle.waitMs("192.168.1.66", 1000 + PAIRING_WINDOW_MS)).toBe(0);
	});
});
