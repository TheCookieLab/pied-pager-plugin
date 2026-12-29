/**
 * Switching a session's model end to end: real Oh My Pi and Pi processes over RPC, two scripted models that
 * say which of them is talking, and a paired iPhone that may prompt.
 */
import { describe, expect, test } from "bun:test";
import { readAudit } from "../../core/prompts";
import { Window } from "./agent-window";

const one = { provider: "faux", id: "faux-1", name: "Faux One" };
const two = { provider: "faux", id: "faux-2", name: "Faux Two" };

describe.each(["omp", "pi"] as const)("switching the model of a real agent (%s)", agent => {
	test("the phone sees the model, switches it, and the next prompt runs on the new one", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const session = await window.rested("This is faux-1");
		expect(session.model).toEqual(one);
		expect(session.thinking).toBeString();
		const id = session.sessionId;

		const listed = await window.models(id);
		// Whatever else this machine is signed in to comes after the session's own provider.
		expect(listed).toMatchObject({ sessionId: id, current: one });
		expect(listed.models.slice(0, 2)).toEqual([one, two]);
		expect(listed.models.length).toBeLessThanOrEqual(200);
		expect(listed.thinkingLevels).toContain("high");

		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", sessionId: id, model: two });
		expect(window.lines.some(line => line.method === "notify" && String(line.message).startsWith("📟 Test iPhone switched the model to Faux Two"))).toBe(true);
		expect((await window.session())?.model).toEqual(two);
		expect(await window.prompt(id, "And now?")).toMatchObject({ status: "started" });
		await window.rested("This is faux-2");

		// A model the agent doesn't have changes nothing.
		expect(await window.change(id, { provider: "faux", modelId: "faux-9" })).toEqual({ status: "rejected", sessionId: id, reason: "unknown_model" });
		expect((await window.session())?.model).toEqual(two);
		expect(readAudit(window.state.home, 10).filter(entry => entry.kind === "model").map(entry => [entry.outcome, entry.model])).toEqual([
			["unknown_model", "faux/faux-9"],
			["switched", "faux/faux-2"],
		]);
	}, 90_000);

	test("the thinking level changes alone, and the model's own limits decide where it lands", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const { sessionId: id } = await window.rested("This is faux-1");
		expect(await window.change(id, { thinking: "high" })).toMatchObject({ status: "switched", model: one, thinking: "high" });
		expect(await window.session()).toMatchObject({ model: one, thinking: "high" });
		expect(await window.change(id, { thinking: "low" })).toMatchObject({ status: "switched", model: one, thinking: "low" });
		expect(window.lines.some(line => line.method === "notify" && line.message === "📟 Test iPhone set thinking to low.")).toBe(true);
		// The second model doesn't reason, so it offers nothing to pick.
		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", model: two });
		expect((await window.models(id)).thinkingLevels.length).toBeLessThanOrEqual(1);
	}, 90_000);

	test("a switch during a run takes effect at once: the run's next step uses the new model", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		const { sessionId: id } = await window.rested("This is faux-1");
		window.type("A slow one");
		await window.poll(async () => ((await window.session())?.state === "working" && window.lines.some(line => line.type === "tool_execution_start") ? true : undefined));
		expect(await window.change(id, { provider: "faux", modelId: "faux-2" })).toMatchObject({ status: "switched", model: two });
		expect(await window.session()).toMatchObject({ state: "working", model: two });
		await window.rested("This is faux-2");
	}, 90_000);

	test("a change made at the keyboard reaches the phone", async () => {
		const window = await Window.start(agent);
		window.type("Hello");
		await window.rested("This is faux-1");
		window.send({ id: "desk", type: "set_model", provider: "faux", modelId: "faux-2" });
		await window.poll(async () => ((await window.session())?.model?.id === "faux-2" ? true : undefined));
	}, 90_000);
});
