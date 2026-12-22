/**
 * Test-only Oh My Pi extension: a scripted model that runs one shell command, then repeats what it got
 * back. Loaded next to Pied Pager by `omp-rpc.test.ts`.
 */
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

export const FAUX_COMMAND = "echo pied-pager-approval-ran";

export default function (pi: { registerProvider(name: string, config: unknown): void }) {
	const mock = createMockModel({
		handler: context => {
			const last = [...context.messages].reverse().find(message => message.role === "toolResult");
			if (!last) return { content: [{ type: "toolCall", name: "bash", arguments: { command: FAUX_COMMAND } }] };
			const text = Array.isArray(last.content) ? last.content.map(part => ("text" in part ? part.text : "")).join("") : "";
			return { content: [`Model saw: ${text}`] };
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
