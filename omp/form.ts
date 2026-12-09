/**
 * Turns an `ask` call's HTML form into the wire {@link FormSchema}, checks answers a device sends, and
 * renders the tool result exactly as OMP's own `ask` does, so the model cannot tell who answered.
 *
 * Parsing and answer text come from OMP itself (the host's bundled copy), so the phone sees the same
 * questions the terminal dialog shows.
 */
import {
	defaultFormData,
	fieldContexts,
	fieldError,
	fieldQuestions,
	formAnswers,
	formContext,
	type FormAnswer,
	isArrayChoice,
	cardContext,
	cardQuestion,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { type HtmlForm, parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { FormData, FormSchema, FormValue, WireField } from "../core/protocol";
import { type AnswerCheck, fingerprintOf, type Question } from "../core/question";

export interface ParsedAsk extends Question {
	html: string;
	form: HtmlForm;
}

/** The form an `ask` call carries, or undefined when its arguments hold none (OMP's ask then reports the error). */
export function readAskHtml(params: unknown): string | undefined {
	if (typeof params === "string") return params;
	if (params && typeof params === "object" && typeof (params as { html?: unknown }).html === "string") {
		return (params as { html: string }).html;
	}
	return undefined;
}

/**
 * Parse an ask form for remote answering. Undefined when the form has nothing a device can answer
 * (no named controls): OMP's own ask reports that to the model, so the request is never published.
 */
export function parseAsk(html: string): ParsedAsk | undefined {
	const form = parseHtmlForm(html);
	const named = form.fields.filter(field => field.name);
	const cards = form.cards.filter(card => card.name);
	if (named.length === 0 && cards.length === 0) return undefined;
	const questions = fieldQuestions(form);
	const contexts = fieldContexts(form);
	const fields: WireField[] = named.map(field => {
		const question = questions.get(field) ?? field.name;
		const context = contexts.get(field) ?? "";
		if (field.kind === "choice") {
			return {
				kind: "choice",
				name: field.name,
				question,
				context,
				multi: isArrayChoice(field),
				select: field.select,
				other: field.other,
				required: field.required,
				options: field.options.map(option => ({
					value: option.value,
					label: spansText(option.label).trim() || option.value,
					checked: option.checked,
					disabled: option.disabled,
				})),
			};
		}
		return {
			kind: "text",
			name: field.name,
			question,
			context,
			type: field.type,
			multiline: field.multiline,
			placeholder: field.placeholder,
			value: field.value,
			required: field.required,
			...(field.min !== undefined ? { min: field.min } : {}),
			...(field.max !== undefined ? { max: field.max } : {}),
			...(field.pattern !== undefined ? { pattern: field.pattern } : {}),
			...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
			...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
		};
	});
	const schema: FormSchema = {
		context: formContext(form),
		fields,
		cards: cards.map(card => ({
			name: card.name,
			question: cardQuestion(card),
			context: cardContext(card),
			yes: card.yes,
			no: card.no,
		})),
	};
	const defaults = { ...defaultFormData(form) };
	const fingerprint = fingerprintOf({ schema, hidden: form.hidden });
	const parsed: ParsedAsk = { html, form, schema, defaults, fingerprint, check: raw => checkAnswer(parsed, raw) };
	return parsed;
}

/**
 * Check a device's answer against the form, the way OMP's dialog would have constrained it: only known
 * controls, option values the form offers (or "Other" text where allowed), the right shape for each
 * control, and the form's own rules (`required`, `min`, `pattern`, …). Hidden inputs always submit the
 * form's values, whatever the device sent. Returns the data OMP's ask would have submitted.
 */
export function checkAnswer(parsed: Pick<ParsedAsk, "form">, raw: unknown): AnswerCheck {
	const errors: Record<string, string> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: { "": "That answer came through garbled. Try sending it again." } };
	const input = raw as Record<string, unknown>;
	const data: FormData = Object.create(null);
	for (const [name, value] of parsed.form.hidden) data[name] = value;
	const hiddenNames = new Set(parsed.form.hidden.map(([name]) => name));
	const known = new Set<string>(hiddenNames);

	for (const field of parsed.form.fields) {
		if (!field.name) continue;
		known.add(field.name);
		const value = input[field.name];
		if (field.kind === "text") {
			if (value !== undefined && typeof value !== "string" && typeof value !== "number") {
				errors[field.name] = "Type your answer here.";
				continue;
			}
			const text = value === undefined ? "" : String(value);
			const problem = fieldError(field, text);
			if (problem) {
				errors[field.name] = problem;
				continue;
			}
			const numeric = (field.type === "number" || field.type === "range") && text.trim() !== "";
			data[field.name] = numeric ? Number(text) : text;
			continue;
		}
		const allowed = new Set(field.options.filter(option => !option.disabled).map(option => option.value));
		const arrayChoice = isArrayChoice(field);
		let picked: string[];
		if (value === undefined || value === null) picked = [];
		else if (arrayChoice && Array.isArray(value) && value.every(item => typeof item === "string")) picked = value;
		else if (!arrayChoice && typeof value === "string") picked = [value];
		else {
			errors[field.name] = arrayChoice ? "Pick from the options." : "Pick one of the options.";
			continue;
		}
		const unknown = picked.filter(item => !allowed.has(item));
		// The UI's "Other" answer contributes one free-text value; anything else must be an offered option.
		if (unknown.length > (field.other ? 1 : 0) || unknown.some(item => item.trim() === "")) {
			errors[field.name] = field.other ? "Pick from the options, or type one answer of your own." : "That isn't one of the options. Pick from the list.";
			continue;
		}
		const cleaned = picked.map(item => (allowed.has(item) ? item : item.trim()));
		const contributed: FormValue | undefined = arrayChoice ? cleaned : cleaned[0];
		const problem = fieldError(field, contributed);
		if (problem) {
			errors[field.name] = problem;
			continue;
		}
		if (contributed !== undefined) data[field.name] = contributed;
	}

	for (const card of parsed.form.cards) {
		if (!card.name) continue;
		known.add(card.name);
		const value = input[card.name];
		if (value === undefined || value === null) continue;
		if (typeof value !== "boolean") {
			errors[card.name] = "Sort this card one way or the other.";
			continue;
		}
		data[card.name] = value;
	}

	for (const name of Object.keys(input)) {
		if (!known.has(name)) errors[name] = "This question isn't part of the ask any more.";
	}
	return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, data: { ...data } };
}

export interface AskResultDetails {
	answers: FormAnswer[];
	timedOut?: boolean;
	/** Who answered, when it was a paired device. OMP's own renderer ignores this key. */
	piedPager?: { deviceName: string };
}

/** The tool result OMP's `ask` returns for submitted data (same text template as `ask-result.md`). */
export function answerResult(
	parsed: ParsedAsk,
	data: FormData,
	deviceName: string,
): { content: { type: "text"; text: string }[]; details: AskResultDetails } {
	const text = `User answers:\n${JSON.stringify(data, null, 2)}`;
	return {
		content: [{ type: "text", text }],
		details: { answers: formAnswers(parsed.form, data), piedPager: { deviceName } },
	};
}
