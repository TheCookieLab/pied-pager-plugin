/**
 * Test-only Pi extension: one scripted model. It answers at length, so a short conversation has something to
 * compact, and it takes a moment over a summary, so a test can look at the session while it compacts. A prompt
 * with "slow" in it makes a run that pauses on a tool.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

interface Context {
	systemPrompt?: string;
	messages: { role: string; content: unknown }[];
}

export default function (pi: { registerProvider(provider: unknown): void }) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux One" }] });
	faux.setResponses(
		Array.from({ length: 40 }, () => async (context: Context) => {
			const last = context.messages.at(-1);
			const asked = last?.role === "user" ? JSON.stringify(last.content) : "";
			if (/ONLY output the structured summary/i.test(context.systemPrompt ?? "") || /summar/i.test(asked)) {
				await new Promise(resolve => setTimeout(resolve, 1500));
				return fauxAssistantMessage("## Goal\nThe summary of everything so far.");
			}
			if (asked.includes("slow")) return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 2" })], { stopReason: "toolUse" });
			return fauxAssistantMessage(`A long answer. ${"All the detail anyone could want. ".repeat(40)}Done.`);
		}) as never,
	);
	pi.registerProvider(faux.provider);
}
