/**
 * Test-only Pi extension: two scripted models that say which of them is talking. A prompt with "slow" in it
 * makes a run of two steps with a pause between, so a test can switch models in the middle.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function (pi: { registerProvider(provider: unknown): void }) {
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", name: "Faux One", reasoning: true },
			{ id: "faux-2", name: "Faux Two" },
		],
	});
	faux.setResponses(
		Array.from({ length: 30 }, () => (context: { messages: { role: string; content: unknown }[] }, options: { reasoning?: string } | undefined, _state: unknown, model: { id: string }) => {
			const last = context.messages.at(-1);
			if (last?.role === "user" && JSON.stringify(last.content).includes("slow")) return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2" })], { stopReason: "toolUse" });
			return fauxAssistantMessage(`This is ${model.id}, thinking ${options?.reasoning ?? "off"}.`);
		}) as never,
	);
	pi.registerProvider(faux.provider);
}
