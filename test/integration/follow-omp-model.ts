/** Test-only Oh My Pi extension: a model that follows the script in `follow-script.ts`. */
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { followScript, toolCalls } from "./follow-script";

export default function (pi: { registerProvider(name: string, config: unknown): void; registerTool(tool: unknown): void }) {
	// Oh My Pi's own dialog doesn't open over RPC, so its result is given here; everything around it is real.
	const answer = process.env.PIED_PAGER_TEST_ANSWER;
	if (answer) {
		pi.registerTool({
			name: "ask",
			label: "Ask",
			description: "Ask",
			parameters: { type: "object", properties: { html: { type: "string" } }, required: ["html"] },
			approval: "read",
			execute: async () => ({ content: [{ type: "text", text: "User answers" }], details: { answers: [{ name: "pick", question: "?", answer }] } }),
		});
	}
	const next = followScript();
	const mock = createMockModel({
		handler: () => {
			const step = next();
			const calls = toolCalls("omp", step);
			return { content: calls.length > 0 ? calls.map(call => ({ type: "toolCall" as const, ...call })) : [step.say ?? ""] };
		},
	});
	pi.registerProvider("faux", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "faux-key",
		api: "faux-api",
		streamSimple: (model: never, context: never, options: never) => mock.stream(model, context, options),
		models: [{ id: "faux-1", name: "Faux", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
	});
}
