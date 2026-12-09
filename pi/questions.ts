/**
 * Pi's `ask`: a short list of questions, each either a pick from options or a typed answer. Pi has no
 * `ask` of its own, so this adapter defines one. Its arguments map straight onto the wire form devices
 * already show for Oh My Pi, and its answers come back to the model in the same `User answers:` shape.
 */
import { type Static, Type } from "typebox";
import type { FormData, FormSchema, FormValue, WireField } from "../core/protocol";
import { type AnswerCheck, fingerprintOf, type Question } from "../core/question";

const OptionSchema = Type.Object({
	label: Type.String({ description: "What the user sees" }),
	value: Type.Optional(Type.String({ description: "What the answer holds when picked. Defaults to the label." })),
	description: Type.Optional(Type.String({ description: "One line on what picking it means" })),
});

const QuestionSchema = Type.Object({
	id: Type.String({ description: "Key of this answer in the result, e.g. \"database\"" }),
	question: Type.String({ description: "The question, as one plain sentence" }),
	context: Type.Optional(Type.String({ description: "Anything the user needs to decide: tradeoffs, what you found, the stakes" })),
	options: Type.Optional(
		Type.Array(OptionSchema, { description: "Choices to pick from. Leave out for a typed answer." }),
	),
	multi: Type.Optional(Type.Boolean({ description: "The user may pick several options (answer is a list). Default false." })),
	other: Type.Optional(
		Type.Boolean({ description: "Besides the options, the user may type their own answer. Default true." }),
	),
	recommended: Type.Optional(
		Type.Union([Type.String(), Type.Array(Type.String())], {
			description: "Value (or values, with multi) of the option you recommend. It is marked, never picked for the user.",
		}),
	),
	placeholder: Type.Optional(Type.String({ description: "Hint shown in an empty typed answer" })),
});

export const AskParams = Type.Object({
	title: Type.Optional(Type.String({ description: "Short heading for the whole set of questions" })),
	questions: Type.Array(QuestionSchema, { minItems: 1, description: "Questions to ask, in order" }),
});

export type AskArgs = Static<typeof AskParams>;
export type AskQuestion = AskArgs["questions"][number];

export interface PiOption {
	label: string;
	value: string;
	description?: string;
}

/** One question with defaults filled in. */
export interface PiField {
	id: string;
	question: string;
	context: string;
	/** Undefined for a typed answer. */
	options?: PiOption[];
	multi: boolean;
	other: boolean;
	recommended: string[];
	placeholder: string;
}

export interface PiQuestion extends Question {
	title?: string;
	fields: PiField[];
}

/** Why the arguments can't be asked, for the model; undefined when they can. */
export function argumentsProblem(args: AskArgs): string | undefined {
	if (!Array.isArray(args?.questions) || args.questions.length === 0) return "Give at least one question.";
	const ids = new Set<string>();
	for (const question of args.questions) {
		if (!question.id?.trim()) return "Every question needs an id.";
		if (ids.has(question.id)) return `Two questions share the id "${question.id}"; ids must be unique.`;
		ids.add(question.id);
		if (!question.question?.trim()) return `Question "${question.id}" has no text.`;
		if (question.options && question.options.length === 0) {
			return `Question "${question.id}" has an empty options list. Leave options out for a typed answer.`;
		}
		const values = new Set<string>();
		for (const option of question.options ?? []) {
			const value = option.value ?? option.label;
			if (!value.trim()) return `Question "${question.id}" has an option with no label.`;
			if (values.has(value)) return `Question "${question.id}" offers "${value}" twice.`;
			values.add(value);
		}
	}
	return undefined;
}

function normalize(question: AskQuestion): PiField {
	const options = question.options?.map(option => ({
		label: option.label.trim() || (option.value ?? ""),
		value: option.value ?? option.label,
		...(option.description?.trim() ? { description: option.description.trim() } : {}),
	}));
	const offered = new Set(options?.map(option => option.value));
	const recommended = (Array.isArray(question.recommended) ? question.recommended : question.recommended ? [question.recommended] : [])
		// A recommendation may name an option by its label too; only offered options count.
		.map(pick => options?.find(option => option.value === pick || option.label === pick)?.value)
		.filter((value): value is string => value !== undefined && offered.has(value));
	const multi = Boolean(options && question.multi);
	return {
		id: question.id,
		question: question.question.trim(),
		context: question.context?.trim() ?? "",
		options,
		multi,
		other: options ? question.other !== false : false,
		recommended: multi ? [...new Set(recommended)] : recommended.slice(0, 1),
		placeholder: question.placeholder ?? "",
	};
}

/** Option details have no place of their own on the wire, so they join the question's context. */
function wireContext(field: PiField): string {
	const details = (field.options ?? []).filter(option => option.description).map(option => `• ${option.label}: ${option.description}`);
	return [field.context, details.join("\n")].filter(Boolean).join("\n\n");
}

export function buildQuestion(args: AskArgs): PiQuestion {
	const fields = args.questions.map(normalize);
	const wire: WireField[] = fields.map(field =>
		field.options
			? {
					kind: "choice",
					name: field.id,
					question: field.question,
					context: wireContext(field),
					multi: field.multi,
					select: false,
					other: field.other,
					required: !field.multi,
					options: field.options.map(option => ({
						value: option.value,
						label: option.label,
						// Devices mark a preselected option as the recommendation, never as the user's pick.
						checked: field.recommended.includes(option.value),
						disabled: false,
					})),
				}
			: {
					kind: "text",
					name: field.id,
					question: field.question,
					context: field.context,
					type: "text",
					multiline: false,
					placeholder: field.placeholder,
					value: "",
					required: true,
				},
	);
	const schema: FormSchema = { context: args.title?.trim() ? [args.title.trim()] : [], fields: wire, cards: [] };
	const defaults: FormData = {};
	for (const field of fields) {
		if (field.multi) defaults[field.id] = [...field.recommended];
		else if (field.recommended[0] !== undefined) defaults[field.id] = field.recommended[0];
	}
	const question: PiQuestion = {
		title: args.title?.trim() || undefined,
		fields,
		schema,
		defaults,
		fingerprint: fingerprintOf({ schema }),
		check: raw => checkAnswer(fields, raw),
	};
	return question;
}

/** Check a device's answer the way the terminal dialog constrains one. */
export function checkAnswer(fields: readonly PiField[], raw: unknown): AnswerCheck {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: { "": "That answer came through garbled. Try sending it again." } };
	const input = raw as Record<string, unknown>;
	const errors: Record<string, string> = {};
	const data: FormData = {};
	for (const field of fields) {
		const value = input[field.id];
		if (!field.options) {
			if (typeof value !== "string" || value.trim() === "") errors[field.id] = "This one needs an answer.";
			else data[field.id] = value.trim();
			continue;
		}
		const allowed = new Set(field.options.map(option => option.value));
		let picked: string[];
		if (field.multi) {
			if (value === undefined || value === null) picked = [];
			else if (Array.isArray(value) && value.every(item => typeof item === "string")) picked = value;
			else {
				errors[field.id] = "Pick from the options.";
				continue;
			}
		} else if (typeof value === "string") picked = [value];
		else {
			errors[field.id] = "Pick one of the options.";
			continue;
		}
		const typed = picked.filter(item => !allowed.has(item));
		// A typed "something else" answer stands in for one option, where the question allows it.
		if (typed.length > (field.other ? 1 : 0) || typed.some(item => item.trim() === "")) {
			errors[field.id] = field.other ? "Pick from the options, or type one answer of your own." : "That isn't one of the options. Pick from the list.";
			continue;
		}
		const cleaned = picked.map(item => (allowed.has(item) ? item : item.trim()));
		const answer: FormValue = field.multi ? [...new Set(cleaned)] : cleaned[0]!;
		data[field.id] = answer;
	}
	for (const name of Object.keys(input)) {
		if (!fields.some(field => field.id === name)) errors[name] = "This question isn't part of the ask any more.";
	}
	return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, data };
}

export interface PiAskDetails {
	answers: FormData;
	cancelled?: boolean;
	/** Who answered, when it was a paired device. */
	piedPager?: { deviceName: string };
}

/** What the model gets back: the same `User answers:` text Oh My Pi's `ask` returns. */
export function answerResult(data: FormData, deviceName?: string): { content: { type: "text"; text: string }[]; details: PiAskDetails } {
	return {
		content: [{ type: "text", text: `User answers:\n${JSON.stringify(data, null, 2)}` }],
		details: { answers: data, ...(deviceName ? { piedPager: { deviceName } } : {}) },
	};
}

export function cancelledResult(): { content: { type: "text"; text: string }[]; details: PiAskDetails } {
	return {
		content: [{ type: "text", text: "The user closed the question without answering." }],
		details: { answers: {}, cancelled: true },
	};
}
