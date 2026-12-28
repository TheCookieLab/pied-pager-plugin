/**
 * The practice question behind `/pager try`: "Tea or coffee?", sent on the same path as an agent's question
 * (the request book, the hub, the signed event stream, a banner), so an accepted answer is proof the whole
 * trip works. No agent asks it, no model is called and nothing reads the answer but the line `/pager` prints.
 */
import { isTailscaleAddress } from "./hub";
import type { FormData, FormSchema } from "./protocol";
import { fingerprintOf, type Question } from "./question";

/** What devices show where a session's project would be. */
export const PRACTICE_PROJECT = "Practice";
export const PRACTICE_TEXT = "Tea or coffee?";
/** Travels with the question as its background, so every app version says what this is, the ones from before `practice` too. */
export const PRACTICE_NOTE = "A practice question from /pager try on your computer. No agent asked it and none sees your answer: it shows that a question reaches you and your answer gets back.";

const FIELD = "drink";
const DRINKS = [
	{ value: "tea", label: "Tea", toast: "🍵 Tea it is" },
	{ value: "coffee", label: "Coffee", toast: "☕ Coffee it is" },
] as const;

/** One pick of two, nothing preselected, no typed answer: the smallest form there is. */
export function practiceQuestion(): Question {
	const schema: FormSchema = {
		context: [PRACTICE_NOTE],
		fields: [
			{
				kind: "choice",
				name: FIELD,
				question: PRACTICE_TEXT,
				context: "",
				multi: false,
				select: false,
				other: false,
				required: true,
				options: DRINKS.map(drink => ({ value: drink.value, label: drink.label, checked: false, disabled: false })),
			},
		],
		cards: [],
	};
	return {
		schema,
		defaults: {},
		fingerprint: fingerprintOf({ practice: schema }),
		check(raw) {
			const value = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>)[FIELD] : undefined;
			if (!DRINKS.some(drink => drink.value === value)) return { ok: false, errors: { [FIELD]: "Pick tea or coffee." } };
			return { ok: true, data: { [FIELD]: value as string } };
		},
	};
}

/** Which networks reach this computer, going by the addresses it serves devices on. */
export type Route = "tailscale" | "local" | "both" | "this_computer";

export function routeOf(urls: readonly string[]): Route {
	const hosts = urls.map(url => {
		try {
			return new URL(url).hostname;
		} catch {
			return url;
		}
	});
	const outside = hosts.filter(host => host !== "127.0.0.1" && host !== "localhost");
	if (outside.length === 0) return "this_computer";
	const tailscale = outside.some(isTailscaleAddress);
	const local = outside.some(host => !isTailscaleAddress(host));
	return tailscale && local ? "both" : tailscale ? "tailscale" : "local";
}

/** What to change when a phone can't get here. It names the choice and leaves it to the user: networks never switch on their own. */
export function routeFix(route: Route): string {
	switch (route) {
		case "tailscale":
			return "This computer listens on Tailscale, so turn Tailscale on on the phone too. At home, /pager listen lan uses your Wi-Fi instead.";
		case "local":
			return "This computer listens on your local network only, so put the phone on the same Wi-Fi. For away from home: Tailscale on both, then /pager listen tailscale.";
		case "both":
			return "Put the phone on the same Wi-Fi as this computer, or turn Tailscale on on it.";
		case "this_computer":
			return "Only this computer can connect right now. Start Tailscale on both for anywhere, or run /pager listen lan to use your home Wi-Fi.";
	}
}

/** The panel `/pager try` keeps up while the question is out. */
/** How a banner for it goes out: with this computer's own key, through the relay (part of Plus), or not at all. */
export type PracticeBanner = "own_key" | "relay" | "none";

const BANNER_LINES: Record<PracticeBanner, string> = {
	own_key: "A banner is on its way too (this computer sends its own). No banner shows while the app is open on screen.",
	relay: "A banner rings if Plus or its free preview is on. Either way it's waiting in the app, and answering there is free.",
	none: "No banner for this one: notifications aren't on in the app yet. Open Pied Pager to see it.",
};

export function practiceWaitingLines(options: { devices: readonly string[]; banner: PracticeBanner; warnings: readonly string[]; escape: boolean }): string[] {
	const names = new Intl.ListFormat("en", { type: "conjunction" }).format(options.devices);
	return [
		`🍵 A practice question is on its way to ${names}: "${PRACTICE_TEXT}"`,
		"",
		"Pick one there. Your agent never sees this one; it shows that a question gets out and your answer gets back.",
		BANNER_LINES[options.banner],
		`Waiting for your answer… Not now? ${options.escape ? "Press Esc or run" : "Run"} /pager try cancel to put this away.`,
		...options.warnings.map(warning => `⚠️  ${warning}`),
		"",
	];
}

/** The receipt at the computer: what was picked, where, and what that proved about the network. */
export function practiceAnsweredMessage(data: FormData, deviceName: string, route: Route): string {
	const drink = DRINKS.find(candidate => candidate.value === data[FIELD]) ?? DRINKS[0];
	const proved: Record<Route, string> = {
		tailscale: "It came over Tailscale, so it works wherever that device has Tailscale on.",
		local: "It came over your local network, so it works while your devices are on it. For away from home: Tailscale on both, then /pager listen tailscale.",
		both: "That proves the network the device is on right now. Heading out? Run /pager try once more on cellular to check Tailscale carries it.",
		this_computer: "It came from this computer itself (the Simulator). A real phone needs Tailscale, or /pager listen lan.",
	};
	return [
		`${drink.toast}, answered on ${deviceName}. That's the whole trip: this computer asked, your answer came back, and it counted once.`,
		"",
		`Real questions travel the same way. ${proved[route]}`,
	].join("\n");
}

/** Nobody answered in time: where it stopped says what to fix. */
export function practiceUnansweredMessage(minutes: number, route: Route, warnings: readonly string[]): string {
	const fix = warnings.length > 0 ? warnings.join(" ") : routeFix(route);
	const rows: [string, string][] = [
		["It never showed in the app", `The phone can't reach this computer. ${fix}`],
		["It showed, but no banner rang", "Allow notifications in Pied Pager (Computers › Notifications). Banners with the app closed are part of Plus; answering in the open app is free."],
		["You answered, no receipt came", "The answer couldn't get back here. Same fix as the first line."],
	];
	const width = Math.max(...rows.map(([label]) => label.length));
	return [
		`⌛ Nobody answered the practice question in ${minutes === 1 ? "a minute" : `${minutes} minutes`}, so it's put away. Where it stopped says what to fix:`,
		"",
		...rows.map(([label, value]) => `  ${label.padEnd(width)}   ${value}`),
		"",
		"/pager status shows where this computer listens. /pager try sends a fresh one.",
	].join("\n");
}
