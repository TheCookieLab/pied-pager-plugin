/** Test-only Pi extension: a model that follows the script in `follow-script.ts`. */
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { followScript, toolCalls } from "./follow-script";

export default function (pi: { registerProvider(provider: unknown): void }) {
	const next = followScript();
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	faux.setResponses(
		Array.from({ length: 30 }, () => () => {
			const step = next();
			const calls = toolCalls("pi", step);
			return calls.length > 0 ? fauxAssistantMessage(calls.map(call => fauxToolCall(call.name, call.arguments as never)), { stopReason: "toolUse" }) : fauxAssistantMessage(step.say ?? "");
		}),
	);
	pi.registerProvider(faux.provider);
}
