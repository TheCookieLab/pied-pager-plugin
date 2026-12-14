import { describe, expect, test } from "bun:test";
import { hostStage } from "../../dev/stages";

/** The automatic half of the end-to-end suite (`bun run e2e host`): it has to stay green, so the gate runs it. */
describe("end-to-end suite, host stage", () => {
	test("every scenario and every protocol and privacy check passes against a real host", async () => {
		const { scenarios, checks } = await hostStage();
		expect(checks.filter(c => !c.ok)).toEqual([]);
		expect(scenarios.filter(r => !r.passed).map(r => r.scenario.id)).toEqual([]);
		expect(scenarios.length).toBeGreaterThan(10);
	}, 60_000);
});
