/**
 * Test-only Oh My Pi extension: two scripted models that say which of them is talking. A prompt with "slow" in
 * it makes a run of two steps with a pause between, so a test can switch models in the middle.
 */
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

export default function (pi: { registerProvider(name: string, config: unknown): void }) {
	const model = (id: string, name: string, reasoning: boolean) => ({ id, name, reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 });
	pi.registerProvider("faux", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "faux-key",
		api: "faux-api",
		streamSimple: (model: { id: string }, context: { messages: { role: string; content: unknown }[] }, options: { reasoning?: string } | undefined) => {
			const last = context.messages.at(-1);
			const slow = last?.role === "user" && JSON.stringify(last.content).includes("slow");
			const mock = createMockModel({
				handler: () => ({ content: slow ? [{ type: "toolCall" as const, name: "bash", arguments: { command: "sleep 2" } }] : [`This is ${model.id}, thinking ${options?.reasoning ?? "off"}.`] }),
			});
			return mock.stream(model as never, context as never, options as never);
		},
		models: [model("faux-1", "Faux One", true), model("faux-2", "Faux Two", false)],
	});
}
