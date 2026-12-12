/**
 * Test-only Pi extension: a scripted model that calls `ask` once, then repeats what it got back.
 * Loaded next to Pied Pager by `pi-rpc.test.ts`.
 */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function (pi: { registerProvider(provider: unknown): void }) {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("ask", {
					questions: [
						{
							id: "db",
							question: "Which database?",
							options: [{ label: "Postgres", value: "postgres" }, { label: "SQLite", value: "sqlite" }],
							recommended: "postgres",
						},
					],
				}),
			],
			{ stopReason: "toolUse" },
		),
		context => {
			const last = [...context.messages].reverse().find(message => message.role === "toolResult");
			const text = last && Array.isArray(last.content) ? last.content.map(part => ("text" in part ? part.text : "")).join("") : "";
			return fauxAssistantMessage(`Model saw: ${text}`);
		},
	]);
	pi.registerProvider(faux.provider);
}
