/**
 * Test-only Oh My Pi extension: one scripted model. It answers at length, so a short conversation has something
 * to compact, and it takes a moment over a summary, so a test can look at the session while it compacts. A
 * prompt with "slow" in it makes a run that pauses on a tool.
 */
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

interface Context {
	systemPrompt?: unknown;
	messages: { role: string; content: unknown }[];
}

export default function (pi: { registerProvider(name: string, config: unknown): void }) {
	pi.registerProvider("faux", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "faux-key",
		api: "faux-api",
		streamSimple: (model: unknown, context: Context, options: unknown) => {
			const last = context.messages.at(-1);
			const asked = last?.role === "user" ? JSON.stringify(last.content) : "";
			const summary = /ONLY the structured summary/i.test(JSON.stringify(context.systemPrompt ?? "")) || /summar/i.test(asked);
			const mock = createMockModel({
				handler: async () => {
					if (summary) {
						await new Promise(resolve => setTimeout(resolve, 1500));
						return { content: ["## Goal\nThe summary of everything so far."] };
					}
					if (asked.includes("slow")) return { content: [{ type: "toolCall" as const, name: "bash", arguments: { command: "sleep 2" } }] };
					return { content: [`A long answer. ${"All the detail anyone could want. ".repeat(40)}Done.`] };
				},
			});
			return mock.stream(model as never, context as never, options as never);
		},
		models: [{ id: "faux-1", name: "Faux One", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
	});
}
