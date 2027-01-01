/**
 * `/pager`: pair a phone or watch, list and unpair paired devices, change settings, and see whether devices can reach
 * this computer.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { uuidv7 } from "./crypto";
import { loadDependency } from "./deps";
import { MAX_CONTINUATIONS } from "./delivery";
import { type Follower, followTarget, type TargetProblem } from "./follow";
import { type Bridge, ipv4Addresses, isTailscaleAddress, listenPlan } from "./hub";
import { LaunchStore, openLaunches, type TerminalHost } from "./launch";
import { ProjectStore } from "./projects";
import { promptPreview, readAudit } from "./prompts";
import { PRACTICE_PROJECT, practiceAnsweredMessage, practiceQuestion, practiceUnansweredMessage, practiceWaitingLines, routeOf } from "./practice";
import { checkApnsKey, describeFailure } from "./push";
import type { RemoteAnswer, RequestBook } from "./requests";
import { defaultSettings, deviceLabel, type HostState, matchDevices, type PairedDevice, RESTART_SETTINGS, type SettingKey, type Settings } from "./state";
import { installedSudo, keyHex, SOCKET_PATH_MAX, sudoFingerprint, sudoSocketPath, sudoSystem } from "./sudo";
import { type Timing, timing } from "./timing";
import { isNewer, manualCommand, restartHint, UPDATE_MODES, type Updater, type UpdateMode } from "./update";

const WIDGET = "pied-pager-pair";
/** The panel `/pager status` and `/pager help` show in, so Esc can put them away. */
const SHEET = "pied-pager-sheet";
const PRACTICE = "pied-pager-practice";
const PRACTICE_CANCELLED = "👋 Practice question put away. /pager try sends another whenever you like.";
const PAIRING_CANCELLED = "👋 Pairing put away, and that code no longer works. Run /pager pair whenever you're ready for a fresh one.";

/**
 * `/pager help`, in the order someone meets the commands: get going, then devices, settings and sessions.
 * A description of 45 characters or fewer keeps its row on one line in a terminal 80 columns wide.
 */
const COMMAND_GROUPS = [
	{
		title: "Start here",
		commands: [
			{ name: "pair", usage: "pair [cancel]", description: "Show a QR code to pair your iPhone and Watch" },
			{ name: "try", usage: "try [cancel]", description: "Send yourself a practice question to answer" },
			{ name: "status", usage: "status", description: "Reach, devices, every setting and its default" },
		],
	},
	{
		title: "Your devices",
		commands: [
			{ name: "devices", usage: "devices", description: "What's paired, and what each device may do" },
			{ name: "unpair", usage: "unpair <name>", description: "Unpair a device (by name or id)" },
			{ name: "allow", usage: "allow <name>", description: "Let an iPhone send prompts and start sessions" },
			{ name: "disallow", usage: "disallow <name>", description: "Take that back (the device can still answer)" },
		],
	},
	{
		title: "Settings",
		commands: [
			{ name: "listen", usage: "listen [where]", description: "Which network your devices connect over" },
			{ name: "prompts", usage: "prompts [on|off]", description: "One switch for prompts from allowed devices" },
			{ name: "summaries", usage: "summaries [on|off]", description: "Two-line session summaries on your devices" },
			{ name: "push", usage: "push [setup|test]", description: "Banners and badges, even with the app closed" },
			{ name: "update", usage: "update [auto|notify|off]", description: "Update now, or choose how updates happen" },
			{ name: "reset", usage: "reset [setting|all]", description: "Put settings back to their defaults" },
		],
	},
	{
		title: "Your sessions",
		commands: [
			{ name: "projects", usage: "projects [forget]", description: "Folders your iPhone can start a session in" },
			{ name: "follow", usage: "follow [off]", description: "Plus: keep at a task until its checks pass" },
			{ name: "sudo", usage: "sudo [setup|off]", description: "Plus: approve sudo with Face ID (Mac only)" },
			{ name: "log", usage: "log", description: "Recent prompts and approvals from devices" },
		],
	},
	{ title: "", commands: [{ name: "help", usage: "help", description: "Show this list" }] },
];

const DEBUG_COMMAND = { name: "debug", usage: "debug", description: "Run the end-to-end tests on your devices" };

/** Other words `/pager` takes for a command, so a good guess lands. Help and Tab list each command once, by its own name. */
const ALIASES: Record<string, string> = {
	practice: "try",
	list: "devices",
	revoke: "unpair",
	remove: "unpair",
	summary: "summaries",
	project: "projects",
	upgrade: "update",
	defaults: "reset",
	settings: "status",
	config: "status",
	hide: "close",
	"-h": "help",
	"--help": "help",
};

/**
 * `/pager debug` (the end-to-end tests) exists only in a source checkout, and only with this set to 1.
 * Its code lives in `dev/`, which the npm package leaves out.
 */
export function debugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PIED_PAGER_DEBUG === "1";
}

/** The groups `/pager help` shows; `/pager debug` joins the last one where it exists. */
function commandGroups() {
	if (!debugEnabled()) return COMMAND_GROUPS;
	const last = COMMAND_GROUPS.at(-1)!;
	return [...COMMAND_GROUPS.slice(0, -1), { ...last, commands: [DEBUG_COMMAND, ...last.commands] }];
}

function subcommands() {
	return commandGroups().flatMap(group => group.commands);
}

/** How far apart two words are, in single-letter edits. */
function editDistance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		row = next;
	}
	return row[b.length]!;
}

/** The command someone most likely meant by `word`: the one it starts, or one a slip of the fingers away. */
export function closestCommand(word: string): string | undefined {
	const typed = word.toLowerCase();
	const names = subcommands().map(sub => sub.name);
	if (typed.length >= 2) {
		const started = names.filter(name => name.startsWith(typed));
		if (started.length === 1) return started[0];
	}
	const near = [...names, ...Object.keys(ALIASES).filter(alias => !alias.startsWith("-"))]
		.map(name => ({ name, distance: editDistance(typed, name) }))
		.filter(({ name, distance }) => distance <= (name.length >= 4 ? 2 : 1) && distance < typed.length)
		.sort((a, b) => a.distance - b.distance)[0];
	if (!near) return undefined;
	const command = ALIASES[near.name] ?? near.name;
	return names.includes(command) ? command : undefined;
}

const PUSH_USAGE = "/pager push setup <path to AuthKey_KEYID.p8> <TEAMID> [KEYID]";
const PUSH_GUIDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../docs/push-setup.md");

const FOLLOW_PROBLEMS: Record<TargetProblem, (folder: string) => string> = {
	no_git: folder => `🧭 ${folder} isn't in a Git repository, and Git is how I tell whether files changed after a test run. Run git init there first.`,
	nested: folder => `🧭 The repository around ${folder} has another one inside it (a submodule, say), and edits in there would slip past me. Follow through works in a repository without them.`,
	unreadable: folder => `🧭 Git couldn't compare the files around ${folder} within five seconds. Check that git status works and is quick there, then try again.`,
};

function shortFolder(folder: string): string {
	const home = os.homedir();
	return folder === home || folder.startsWith(home + path.sep) ? `~${folder.slice(home.length)}` : folder;
}

const UPDATE_MODE_TEXT: Record<UpdateMode, string> = {
	auto: "Install new versions on their own (the default)",
	notify: "Only say when a new version is out",
	off: "Never ask npm; update by hand",
};

/** One `/pager` completion; both harnesses' autocomplete items have this shape. */
export interface AutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

/** The little of a harness's UI `/pager` needs. Each adapter maps it onto its own. */
export interface PagerUI {
	notify(text: string, level: "info" | "warning" | "error"): void;
	/**
	 * Show `lines` above the editor until called again with undefined. Adapters must show every line:
	 * both harnesses cut plain line widgets at ten lines, which would cut the QR code.
	 */
	setPanel(key: string, lines: readonly string[] | undefined): void;
	/**
	 * Call `handler` when Esc is pressed, until the returned function is called. Optional: only a
	 * terminal has keys. Adapters let Esc through while the agent works, so it still stops the agent.
	 */
	onEscape?(handler: () => void): () => void;
	/** Ask yes or no in the terminal. */
	confirm?(title: string, message: string): Promise<boolean>;
}

/** The window `/pager` was typed in, for the commands that are about its session. */
export interface PagerWindow {
	cwd: string;
	running(): boolean;
	/** Why Follow through can't work here; undefined when it can. */
	followProblem?: "unlisted" | "old_agent";
	/** Give the agent the tool it lists a followed task's outcomes with. */
	offerFollowTool?(): void | Promise<void>;
}

/** Whether raw terminal input is a press of Esc: plain, or in the kitty keyboard protocol (not its release). */
export function isEscapePress(data: string): boolean {
	return data === "\x1b" || /^\x1b\[27(;1(:1)?)?u$/.test(data);
}

/** The `/pager help` list, headed with the running version when there is one. */
export function pagerUsage(version?: string): string {
	const groups = commandGroups();
	const width = Math.max(...groups.flatMap(group => group.commands.map(sub => sub.usage.length))) + 2;
	return [
		`📟 Pied Pager${version ? ` ${version}` : ""}: answer your agent's questions from your iPhone and Apple Watch.`,
		...groups.flatMap(group => ["", ...(group.title ? [group.title] : []), ...group.commands.map(sub => `  /pager ${sub.usage.padEnd(width)}${sub.description}`)]),
		"",
		"/pager on its own shows the status.",
	].join("\n");
}

export const PAGER_USAGE = pagerUsage();

/** Every setting, in the order `/pager status` lists them: the ones a command changes, then the keys of `config.json`. */
export const SETTING_KEYS: readonly SettingKey[] = ["listen", "prompts", "summaries", "updates", "summaryModel", "pushPreview", "finishBannerSeconds", "hostName", "port", "answerWindowSeconds", "launchCommands"];

/** The command that shows and changes a setting. The others are edited in `config.json`. */
const SETTING_COMMANDS: Partial<Record<SettingKey, string>> = { listen: "listen", prompts: "prompts", summaries: "summaries", updates: "update" };

/** A setting's value as you'd type it: the word its command takes, or what goes in `config.json`. */
function settingValue(key: SettingKey, value: Settings[SettingKey]): string {
	const text = value === undefined ? "not set" : !SETTING_COMMANDS[key] ? JSON.stringify(value) : typeof value === "boolean" ? (value ? "on" : "off") : String(value);
	// Long ones (a model's id, a start command) are clipped to keep the table's columns narrow; the file has them whole.
	return text.length > 20 ? `${text.slice(0, 19)}…` : text;
}

/**
 * Whether a setting counts as moved off its default. The name doesn't: it was this computer's own name on the
 * day Pied Pager first ran, and a computer's name drifts with its network, so "back to the default" could
 * rename it on every device by surprise. `/pager reset hostName` still does it when asked by name.
 */
function countsAsChanged(row: SettingRow): boolean {
	return row.changed && row.key !== "hostName";
}

/** One setting, as `/pager status` and `/pager reset` talk about it. */
interface SettingRow {
	key: SettingKey;
	/** What the row is called: the command that changes it, or its key in `config.json`. */
	label: string;
	now: string;
	standard: string;
	changed: boolean;
	/** What the value means right now, in few enough words that the row fits a terminal 80 columns wide. */
	note: string;
}

/** The settings `/pager listen` takes besides one of this computer's addresses, with what each does. */
export const LISTEN_MODES = [
	{ mode: "auto", meaning: "Tailscale when it runs, otherwise this computer only (the default)" },
	{ mode: "tailscale", meaning: "Tailscale only: your phone reaches this computer from anywhere" },
	{ mode: "lan", meaning: "Every network here: your home Wi-Fi, and Tailscale too" },
	{ mode: "loopback", meaning: "This computer only, for the Simulator" },
] as const;

function addressMeaning(address: string): string {
	return isTailscaleAddress(address) ? "This Tailscale address only" : "This address only";
}

/** What each listen mode does, in the few words a row of `/pager status` has room for. */
const LISTEN_NOTES: Partial<Record<string, string>> = {
	auto: "Tailscale, else this computer only",
	tailscale: "Tailscale only",
	lan: "your home Wi-Fi and Tailscale",
	loopback: "this computer only",
};

/** What a listen setting does, worded to follow a colon mid-sentence. */
function listenMeaning(setting: string): string {
	const meaning = (LISTEN_MODES.find(choice => choice.mode === setting)?.meaning ?? addressMeaning(setting)).replace(" (the default)", "");
	return meaning.startsWith("Tailscale") ? meaning : `${meaning.charAt(0).toLowerCase()}${meaning.slice(1)}`;
}

/** What `/pager <argumentPrefix>` completes to: a subcommand, after `unpair` a paired device, after `push` its actions. */
export function pagerCompletions(
	argumentPrefix: string,
	devices: readonly PairedDevice[],
	addresses: readonly string[] = ipv4Addresses(),
	projects: readonly string[] = [],
): AutocompleteItem[] | null {
	const text = argumentPrefix.trimStart().toLowerCase();
	const revoke = /^(unpair|revoke|allow|disallow)\s+(.*)$/.exec(text);
	let items: AutocompleteItem[];
	if (revoke) {
		items = devices
			.filter(device => device.name.toLowerCase().startsWith(revoke[2]!) || device.deviceId.startsWith(revoke[2]!))
			.map(device => ({
				value: `${revoke[1]} ${device.name}`,
				label: device.name,
				description: `Paired ${sinceDay(device.pairedAt)}`,
			}));
	} else if (/^projects\s+forget\s+/.test(text)) {
		const prefix = text.replace(/^projects\s+forget\s+/, "");
		items = projects.filter(name => name.toLowerCase().startsWith(prefix)).map(name => ({ value: `projects forget ${name}`, label: name, description: "Take it off your iPhone's list" }));
	} else if (/^projects\s+\S*$/.test(text)) {
		const prefix = text.replace(/^projects\s+/, "");
		items = [{ value: "projects forget ", label: "projects forget", description: "Take a folder off your iPhone's list" }].filter(item => item.label.slice(9).startsWith(prefix));
	} else if (/^follow\s+\S*$/.test(text)) {
		const prefix = text.replace(/^follow\s+/, "");
		items = [{ value: "follow off", label: "follow off", description: "Stop following this task" }].filter(item => item.label.slice(7).startsWith(prefix));
	} else if (/^prompts\s+\S*$/.test(text)) {
		const prefix = text.replace(/^prompts\s+/, "");
		items = [
			{ value: "prompts on", label: "prompts on", description: "Allowed devices can send prompts to sessions here" },
			{ value: "prompts off", label: "prompts off", description: "No prompts from any device, at once" },
		].filter(item => item.label.slice(8).startsWith(prefix));
	} else if (/^sudo\s+\S*$/.test(text)) {
		const prefix = text.replace(/^sudo\s+/, "");
		items = [
			{ value: "sudo setup", label: "sudo setup", description: "Get the command that lets your iPhone approve sudo" },
			{ value: "sudo off", label: "sudo off", description: "Stop asking the iPhone, at once" },
			{ value: "sudo status", label: "sudo status", description: "Check where Remote Sudo stands" },
		].filter(item => item.label.slice(5).startsWith(prefix));
	} else if (/^summaries\s+\S*$/.test(text)) {
		const prefix = text.replace(/^summaries\s+/, "");
		items = [
			{ value: "summaries on", label: "summaries on", description: "A small model sums up each session when it settles" },
			{ value: "summaries off", label: "summaries off", description: "No model calls: rows show the agent's own last words" },
		].filter(item => item.label.slice(10).startsWith(prefix));
	} else if (/^reset\s+\S*$/.test(text)) {
		const prefix = text.replace(/^reset\s+/, "");
		items = [
			{ value: "reset all", label: "reset all", description: "Every setting back to its default, without asking" },
			...SETTING_KEYS.map(key => ({ value: `reset ${key}`, label: `reset ${key}`, description: "Just this one, back to its default" })),
		].filter(item => item.label.slice(6).toLowerCase().startsWith(prefix));
	} else if (/^update\s+\S*$/.test(text)) {
		const prefix = text.replace(/^update\s+/, "");
		items = UPDATE_MODES.map(mode => ({ value: `update ${mode}`, label: `update ${mode}`, description: UPDATE_MODE_TEXT[mode] })).filter(item =>
			item.label.slice(7).startsWith(prefix),
		);
	} else if (/^listen\s+\S*$/.test(text)) {
		const prefix = text.replace(/^listen\s+/, "");
		items = [
			...LISTEN_MODES.map(({ mode, meaning }) => ({ value: `listen ${mode}`, label: `listen ${mode}`, description: meaning })),
			...addresses.map(address => ({ value: `listen ${address}`, label: `listen ${address}`, description: addressMeaning(address) })),
		].filter(item => item.label.slice(7).startsWith(prefix));
	} else if (/^pair\s+\S*$/.test(text)) {
		const prefix = text.replace(/^pair\s+/, "");
		items = [{ value: "pair cancel", label: "pair cancel", description: "Put the QR code away; its code stops working" }].filter(item =>
			item.label.slice(5).startsWith(prefix),
		);
	} else if (/^try\s+\S*$/.test(text)) {
		const prefix = text.replace(/^try\s+/, "");
		items = [{ value: "try cancel", label: "try cancel", description: "Put the practice question away" }].filter(item => item.label.slice(4).startsWith(prefix));
	} else if (/^push\s+\S*$/.test(text)) {
		const prefix = text.replace(/^push\s+/, "");
		items = [
			{ value: "push setup ", label: "push setup", description: "Give this computer your APNs key" },
			{ value: "push test", label: "push test", description: "Send a test banner to your devices" },
		].filter(item => item.label.slice(5).startsWith(prefix));
	} else if (/\s/.test(text)) {
		return null;
	} else {
		items = subcommands().filter(sub => sub.name.startsWith(text)).map(sub => ({
			// A trailing space lets the next word's choices come up.
			value: ["unpair", "push", "summaries", "allow", "disallow", "prompts", "projects", "listen", "update", "reset", "follow", "sudo"].includes(sub.name) ? `${sub.name} ` : sub.name,
			label: sub.usage,
			description: sub.description,
		}));
	}
	return items.length > 0 ? items : null;
}

/** The folder names `/pager projects forget` completes to. */
export function projectNames(home: string | undefined): string[] {
	return home ? [...new Set(new ProjectStore(home).list().map(project => project.name))] : [];
}

/** The `piedpager://pair?…` URL a device scans. */
export function pairingUrl(offer: {
	hostId: string;
	hostName: string;
	urls: string[];
	code: string;
	keyFingerprint: string;
	keyHash?: string;
	expiresAt: string;
}): string {
	const query = new URLSearchParams();
	query.set("hostId", offer.hostId);
	query.set("hostName", offer.hostName);
	for (const url of offer.urls) query.append("url", url);
	query.set("code", offer.code);
	query.set("fp", offer.keyFingerprint);
	if (offer.keyHash) query.set("fpf", offer.keyHash);
	query.set("exp", offer.expiresAt);
	return `piedpager://pair?${query.toString()}`;
}

const PAIRED_LINES = [
	(names: string) => `📟 Beep beep! Pied Pager is paired with ${names}. When this computer has a question, it'll page you there.`,
	(names: string) => `🎶 Pied Pager is paired with ${names}. Questions from this computer will follow the tune right to it.`,
	(names: string) => `🎉 Pied Pager is paired with ${names}. Wander off: when this computer needs you, it'll find you.`,
];

/** The celebration when devices pair: one of a few lines, naming them. */
export function pairedMessage(names: string[], pick = Math.random()): string {
	const list = new Intl.ListFormat("en", { type: "conjunction" }).format(names);
	return PAIRED_LINES[Math.floor(pick * PAIRED_LINES.length) % PAIRED_LINES.length]!(list);
}

/**
 * What to do right after pairing, under the celebration: prove the trip with a practice question, and, for
 * a device that could prompt but may not yet (`allowLabel`), the one optional command that lets it. Pairing
 * itself never lets a device prompt, so the command stands on a line of its own, ready to copy.
 */
export function pairedNextSteps(allowLabel?: string): string[] {
	const lines = ["", `Try it: /pager try sends a practice question ("Tea or coffee?") to answer there.`];
	if (allowLabel) lines.push("", `Optional: to send follow-up prompts from ${allowLabel} too, run`, `  /pager allow ${allowLabel}`);
	return lines;
}

function formatTime(iso: string): string {
	return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** "today", "yesterday", "3 days ago", or the date once it's more than a week back. */
export function sinceDay(iso: string, now = new Date()): string {
	const then = new Date(iso);
	const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const days = Math.round((midnight(now) - midnight(then)) / 86_400_000);
	if (days <= 0) return "today";
	if (days === 1) return "yesterday";
	if (days < 7) return `${days} days ago`;
	return `on ${then.toLocaleDateString()}`;
}

function count(n: number, one: string, many = `${one}s`): string {
	return `${n} ${n === 1 ? one : many}`;
}

function listNames(names: readonly string[]): string {
	return new Intl.ListFormat("en", { type: "conjunction" }).format(names);
}

/** Rows of `label  value`, with the values lined up. */
function table(rows: readonly (readonly [string, string])[]): string[] {
	const width = Math.max(...rows.map(([label]) => label.length));
	return rows.map(([label, value]) => `  ${label.padEnd(width)}   ${value}`);
}

/**
 * The hello a computer gets once, in the first window that opens with nothing paired: installing a plugin shows
 * nothing by itself, and this is the one command that gets anywhere. Undefined every time after.
 */
export function welcomeMessage(state: Pick<HostState, "devices" | "claimWelcome">): string | undefined {
	// Claimed either way: someone who paired long ago and unpairs one day is not new here.
	if (!state.claimWelcome() || state.devices().length > 0) return undefined;
	return "📟 Pied Pager is ready when you are. Run /pager pair and scan the code with your iPhone; /pager help lists the rest.";
}

/** The line both adapters show once a paired device answered and the terminal dialog closed. */
export function answeredOnMessage(deviceName: string): string {
	return `📟 Answered on ${deviceName}. Carrying on!`;
}

/**
 * The line Oh My Pi's window shows once a paired device answered one of its approval prompts. `label` is the
 * prompt's own wording for the choice, so the terminal records exactly what was picked.
 */
export function approvalAnsweredMessage(choice: { label: string; role: string }, deviceName: string): string {
	return choice.role === "deny" ? `📟 ${choice.label} on ${deviceName}. That one stays put.` : `📟 ${choice.label} on ${deviceName}. Off it goes!`;
}

/** The line a window shows once an iPhone answered a sudo of its agent's. */
export function sudoAnsweredMessage(approved: boolean, deviceName: string): string {
	return approved ? `🔐 Sudo approved on ${deviceName}. Off it goes!` : `🔐 Sudo denied on ${deviceName}. That one stays put.`;
}

/** `text` as one word of a shell command. */
export function shellQuote(text: string): string {
	return /^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/** `file` as one word of a shell command, from `~` when it's in the home folder, so the command stays short. */
export function shellPath(file: string, home = os.homedir()): string {
	const inside = home.length > 1 && file.startsWith(`${home}/`) ? file.slice(home.length + 1) : undefined;
	return inside && shellQuote(inside) === inside ? `~/${inside}` : shellQuote(file);
}

/** What `/pager` says when a subcommand threw: the error, and a way forward. */
export function snagMessage(error: unknown): string {
	return `😵 /pager hit a snag: ${error instanceof Error ? error.message : String(error)}\nTry again, or run /pager help.`;
}

/** The part of the {@link Bridge} `/pager` uses, so its copy can be tested without serving anything. */
export type PagerBridge = Pick<Bridge, "start" | "urls" | "status" | "listen" | "keyFingerprint" | "keyHash" | "pushError" | "testPush" | "releaseBadges">;

export class PagerCommands {
	private stopPairing?: () => void;
	/** Puts away the practice question that is out, saying nothing. */
	private stopPractice?: () => void;
	private closeSheet?: () => void;
	private stopDebug?: () => void;
	private readonly timing: Timing;

	constructor(
		private readonly state: HostState,
		private readonly book: RequestBook,
		private readonly bridge: PagerBridge,
		overrides: Partial<Timing> = {},
		private readonly updater?: Updater,
		private readonly follower?: Follower,
		/** Where sessions a device starts live, to list the ones open now. */
		private readonly launcher?: Pick<TerminalHost, "names" | "attach">,
	) {
		this.timing = timing(overrides);
		this.projects = new ProjectStore(state.home);
	}

	private readonly projects: ProjectStore;

	/** This computer's own addresses; tests stand in for them. */
	addresses: () => string[] = ipv4Addresses;

	/** The Mac Remote Sudo runs on; tests stand in for it. */
	sudoSystem = sudoSystem();

	async run(args: string, ctx: { ui: PagerUI; window?: PagerWindow }): Promise<void> {
		const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
		// Whatever /pager does next, the last status or help it showed is old news.
		const sheetWasOpen = this.closeSheet !== undefined;
		this.closeSheet?.();
		const typed = sub.toLowerCase();
		switch (Object.hasOwn(ALIASES, typed) ? ALIASES[typed] : typed) {
			case "pair":
				if (/^(cancel|stop|close|off)$/i.test(rest[0] ?? "")) return this.cancelPairing(ctx);
				return this.pair(ctx);
			case "try":
				if (/^(cancel|stop|close|off)$/i.test(rest[0] ?? "")) return this.cancelPractice(ctx);
				return this.practice(ctx);
			case "devices":
				return this.devices(ctx);
			case "unpair":
				return this.unpair(rest.join(" "), ctx);
			case "status":
				return this.status(ctx);
			case "listen":
				return this.listen(rest[0], ctx);
			case "push":
				return this.push(rest, ctx);
			case "summaries":
				return this.summaries(rest[0], ctx);
			case "allow":
				return this.allow(rest.join(" "), true, ctx);
			case "disallow":
				return this.allow(rest.join(" "), false, ctx);
			case "prompts":
				return this.prompts(rest[0], ctx);
			case "projects":
				return this.projectList(rest, ctx);
			case "follow":
				return this.follow(rest[0], ctx);
			case "sudo":
				return this.sudo(rest, ctx);
			case "log":
				return this.log(ctx);
			case "update":
				return this.update(rest[0], ctx);
			case "reset":
				return this.reset(rest[0], ctx);
			case "debug":
				if (debugEnabled()) return this.debug(args.trim().replace(/^\S+\s*/, ""), ctx);
				break;
			case "close":
				// The sheet closed above; an open pairing code or practice question goes too.
				if (this.stopPairing) return this.cancelPairing(ctx);
				if (this.stopPractice) return this.cancelPractice(ctx);
				if (!sheetWasOpen) ctx.ui.notify("Nothing from /pager is open, so there's nothing to put away.", "info");
				return;
			case "help":
				return this.showSheet(pagerUsage(this.updater?.running), "info", ctx);
		}
		const meant = closestCommand(typed);
		this.showSheet(`🤔 /pager doesn't know "${sub}".${meant ? ` Did you mean /pager ${meant}?` : ""} Here's what it can do:\n\n${pagerUsage(this.updater?.running)}`, "warning", ctx);
	}

	/**
	 * Show a long read (status, help) above the editor until Esc or the next /pager, so it doesn't
	 * stay in the transcript. Without keys to put it away, it's a plain notice instead.
	 */
	private showSheet(text: string, level: "info" | "warning", ctx: { ui: PagerUI }): void {
		if (!ctx.ui.onEscape) {
			ctx.ui.notify(text, level);
			return;
		}
		ctx.ui.setPanel(SHEET, [...text.split("\n"), "", "Press Esc or run /pager close to put this away."]);
		const stopEscape = ctx.ui.onEscape(() => close());
		const close = () => {
			stopEscape();
			ctx.ui.setPanel(SHEET, undefined);
			if (this.closeSheet === close) this.closeSheet = undefined;
		};
		this.closeSheet = close;
	}

	/** The end-to-end tests, loaded only when asked for: they aren't in the npm package. */
	private async debug(args: string, ctx: { ui: PagerUI }): Promise<void> {
		let debug: typeof import("../dev/debug");
		try {
			debug = await import("../dev/debug");
		} catch {
			ctx.ui.notify("🧪 /pager debug comes with a source checkout of Pied Pager, not the npm package. Clone the repo and run plugin/setup.sh.", "warning");
			return;
		}
		this.stopDebug = debug.stopDebug;
		await debug.runDebug(args, { state: this.state, book: this.book, bridge: this.bridge, ui: ctx.ui });
	}

	private async pair(ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const urls = this.bridge.urls();
		const status = this.bridge.status();
		if (urls.length === 0) {
			const why = status.role === "follower" ? status.note : (status.error ?? (status.role === "leader" ? status.note : undefined));
			ctx.ui.notify(
				[
					"📵 Your phone can't reach this computer yet, so there's nothing to pair with.",
					"",
					why ?? "The window that serves devices is still starting. Give it a second and try again.",
					"",
					"/pager status shows the details.",
				].join("\n"),
				"error",
			);
			return;
		}
		this.stopPairing?.();
		const { code, expiresAt } = this.state.createPairingCode();
		const url = pairingUrl({
			hostId: this.state.config.hostId,
			hostName: this.state.config.hostName,
			urls,
			code,
			keyFingerprint: this.bridge.keyFingerprint,
			keyHash: this.bridge.keyHash,
			expiresAt,
		});
		let qr: string[];
		try {
			const { renderUnicodeCompact } = await loadDependency("uqr", () => import("uqr"));
			qr = renderUnicodeCompact(url, { ecc: "L", border: 1 }).split("\n");
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		const lines = [
			`📟 Pair your iPhone with ${this.state.config.hostName}: open Pied Pager, tap Pair a computer, and scan this.`,
			"",
			...qr,
			"",
			// The app's typed-code screen quotes this line; keep its shape.
			`Or enter code ${code} at ${urls[0]}`,
			`Waiting for your phone… The code works until ${formatTime(expiresAt)}. Your Apple Watch pairs through the phone.`,
			`Not now? ${ctx.ui.onEscape ? "Press Esc or run" : "Run"} /pager pair cancel to put this away.`,
		];
		const note = status.role === "leader" ? status.note : undefined;
		if (note) lines.push(`⚠️  ${note}`);
		lines.push(`Host key ${this.bridge.keyFingerprint}`, "");
		ctx.ui.setPanel(WIDGET, lines);

		// A device pairing again keeps its id, so a new pairing time counts as well.
		const known = new Map(this.state.devices().map(device => [device.deviceId, device.pairedAt]));
		const deadline = Date.parse(expiresAt);
		const timer = setInterval(() => {
			const devices = this.state.devices();
			const added = devices.filter(device => known.get(device.deviceId) !== device.pairedAt);
			if (added.length > 0) {
				// Only the device that used this panel's code is offered prompting: a companion (the Watch) pairs with a
				// code its iPhone asked for, and its own app says what to run here if it's to prompt too.
				const scanned = this.state.pairingCodeIsLive(code) ? undefined : [...added].sort((a, b) => a.pairedAt.localeCompare(b.pairedAt))[0];
				stop();
				const allowLabel = scanned && !scanned.prompts?.allowed ? deviceLabel(scanned, devices) : undefined;
				ctx.ui.notify([pairedMessage(added.map(device => device.name)), ...pairedNextSteps(allowLabel)].join("\n"), "info");
			} else if (Date.now() > deadline) {
				stop();
				ctx.ui.notify("⌛ The pairing code ran out (they last 10 minutes, to keep strangers out). Run /pager pair for a fresh one whenever you're ready.", "warning");
			}
		}, this.timing.pairPollMs);
		timer.unref?.();
		const stopEscape = ctx.ui.onEscape?.(() => {
			stop();
			ctx.ui.notify(PAIRING_CANCELLED, "info");
		});
		// Once the panel is gone, its code is no use to anyone: a paired or expired one is already spent,
		// and a dismissed one shouldn't keep working where nobody sees it.
		const stop = () => {
			clearInterval(timer);
			stopEscape?.();
			ctx.ui.setPanel(WIDGET, undefined);
			this.state.cancelPairingCode(code);
			if (this.stopPairing === stop) this.stopPairing = undefined;
		};
		this.stopPairing = stop;
	}

	/** `/pager pair cancel`: put the QR code away and make its code stop working. */
	private cancelPairing(ctx: { ui: PagerUI }): void {
		if (!this.stopPairing) {
			ctx.ui.notify("No pairing code is open, so there's nothing to put away. /pager pair shows one.", "info");
			return;
		}
		this.stopPairing();
		ctx.ui.notify(PAIRING_CANCELLED, "info");
	}

	/**
	 * `/pager try`: send the practice question to every paired device, on the path an agent's question takes,
	 * and say what came back. It asks no model and gives no device anything it didn't have.
	 */
	private async practice(ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const devices = this.state.devices();
		if (devices.length === 0) {
			ctx.ui.notify("📱 Nothing is paired yet, so there's nobody to ask. Run /pager pair, scan the code with your iPhone, then /pager try.", "warning");
			return;
		}
		const { urls, warnings } = this.reach();
		if (urls.length === 0) {
			ctx.ui.notify(
				[
					"📵 Your devices can't reach this computer right now, so a practice question would go nowhere.",
					"",
					...(warnings.length > 0 ? warnings : ["The window that serves devices is still starting. Give it a second and try again."]),
					"",
					"/pager status shows the details.",
				].join("\n"),
				"error",
			);
			return;
		}
		// A second try replaces the first, which closes as superseded on every device.
		this.stopPractice?.();
		const route = routeOf(urls);
		let settled = false;
		const finish = (after?: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			stopEscape?.();
			unsubscribe();
			ctx.ui.setPanel(PRACTICE, undefined);
			if (this.stopPractice === putAway) this.stopPractice = undefined;
			after?.();
		};
		const request = this.book.publish(
			{ question: practiceQuestion(), practice: true, toolCallId: "practice", sessionId: `practice-${uuidv7()}`, project: PRACTICE_PROJECT, subagent: false, expiresAt: null },
			(answer: RemoteAnswer) => finish(() => ctx.ui.notify(practiceAnsweredMessage(answer.data, answer.device.name, route), "info")),
		);
		const putAway = () => finish(() => this.book.close(request.requestId, "superseded"));
		this.stopPractice = putAway;
		// The window's session ended under it (the book closed everything): nothing is left to wait for. An
		// accepted answer is not this listener's to settle: the book hands it over right after saying so.
		const unsubscribe = this.book.subscribe(changed => {
			if (changed.requestId === request.requestId && changed.state !== "open" && changed.state !== "accepted") finish();
		});
		const timer = setTimeout(() => {
			finish(() => {
				this.book.close(request.requestId, "expired");
				// Read afresh: the network may be what changed while it waited.
				const now = this.reach();
				ctx.ui.notify(practiceUnansweredMessage(Math.max(1, Math.round(this.timing.practiceMs / 60_000)), routeOf(now.urls), now.warnings), "warning");
			});
		}, this.timing.practiceMs);
		timer.unref?.();
		const stopEscape = ctx.ui.onEscape?.(() => {
			finish(() => {
				this.book.close(request.requestId, "cancelled");
				ctx.ui.notify(PRACTICE_CANCELLED, "info");
			});
		});
		ctx.ui.setPanel(
			PRACTICE,
			practiceWaitingLines({
				devices: devices.map(device => deviceLabel(device, devices)),
				banner: this.state.apns() ? (devices.some(device => device.push) ? "own_key" : "none") : this.relayedDevices().length > 0 ? "relay" : "none",
				warnings,
				escape: ctx.ui.onEscape !== undefined,
			}),
		);
	}

	/** `/pager try cancel`: put the practice question away. */
	private cancelPractice(ctx: { ui: PagerUI }): void {
		if (!this.stopPractice) {
			ctx.ui.notify("No practice question is out, so there's nothing to put away. /pager try sends one.", "info");
			return;
		}
		this.stopPractice();
		ctx.ui.notify(PRACTICE_CANCELLED, "info");
	}

	private devices(ctx: { ui: PagerUI }): void {
		const devices = this.state.devices();
		if (devices.length === 0) {
			ctx.ui.notify("📱 Nothing paired yet. Run /pager pair, scan the code with your iPhone, and you're set.", "info");
			return;
		}
		ctx.ui.notify(
			[`📱 ${count(devices.length, "paired device")}`, "", ...table(devices.map(describe)), "", "To unpair one: /pager unpair <name>"].join("\n"),
			"info",
		);
	}

	private unpair(query: string, ctx: { ui: PagerUI }): void {
		const names = this.state.devices().map(device => device.name);
		const paired = names.length > 0 ? ` Paired now: ${listNames(names)}.` : " Nothing is paired right now.";
		if (!query) {
			ctx.ui.notify(`Which device should go? /pager unpair <name or id>.${paired}`, "warning");
			return;
		}
		const removed = this.state.revoke(query);
		if (removed.length === 0) {
			ctx.ui.notify(`No paired device goes by "${query}".${paired}`, "warning");
			return;
		}
		// Their badge still counts this computer's open questions; nothing it sends reaches them now.
		void this.bridge.releaseBadges(removed);
		const pronoun = removed.length === 1 ? "It" : "They";
		const trusted = installedSudo(this.sudoSystem.settingsFile, this.sudoSystem.uid)?.keys ?? [];
		const sudo = removed.some(device => device.sudo && trusted.includes(keyHex(device.sudo.key)));
		ctx.ui.notify(
			`👋 Unpaired ${listNames(removed.map(device => device.name))}. ${pronoun} can no longer see or answer this computer's questions. Changed your mind? Pair again with /pager pair.${sudo ? "\n\n🔐 Sudo on this Mac still trusts its key. Run /pager sudo off for the command that ends that." : ""}`,
			"info",
		);
	}

	private async status(ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const status = this.bridge.status();
		const devices = this.state.devices();
		const open = this.book.open().length;
		const warnings: string[] = [];
		let reach: string;
		if (status.role === "leader") {
			reach = status.urls.length > 0 ? status.urls.join(", ") : "nowhere yet";
			if (status.error) warnings.push(status.error);
			if (status.note) warnings.push(status.note);
		} else if (status.role === "follower") {
			reach = status.urls.length > 0 ? `${status.urls.join(", ")} (served by another agent window)` : "another agent window serves devices";
			if (status.note) warnings.push(status.note);
		} else {
			if (status.error) {
				reach = "nowhere until setup is finished";
				warnings.push(status.error);
			} else {
				reach = "reconnecting…";
				warnings.push("Lost touch with the agent window that serves devices. Retrying on its own.");
			}
		}
		const lines = [
			`📟 Pied Pager on ${this.state.config.hostName}`,
			"",
			...table([
				["Reachable at", reach],
				["Paired", devices.length > 0 ? listNames(devices.map(device => device.name)) : "nothing yet"],
				["Waiting", open > 0 ? `${count(open, "question")} in this window` : "no questions right now"],
				["Push banners", this.pushSummary()],
				...(this.updater ? [["Version", this.versionLine()] as [string, string]] : []),
				["Host key", this.bridge.keyFingerprint],
			]),
			"",
			...this.settingsLines(),
		];
		const started = this.launcher ? await openLaunches(new LaunchStore(this.state.home), this.launcher) : [];
		if (started.length > 0) {
			lines.push(
				"",
				`Started from your devices and still open (${started.length}):`,
				...table(started.map(record => [`${record.project} · ${record.agent === "omp" ? "Oh My Pi" : "Pi"}, from ${record.device}`, this.launcher!.attach(record.name)] as const)),
				"Paste a command to sit down at that session. Ending it on the iPhone closes it here too.",
			);
		}
		if (warnings.length > 0) lines.push("", ...warnings.map(warning => `⚠️  ${warning}`));
		if (devices.length === 0) lines.push("", "Next: /pager pair to pair your iPhone.");
		else if (!this.canPush()) lines.push("", "Tip: /pager push shows how to page your iPhone even when the app is closed.");
		this.showSheet(lines.join("\n"), warnings.length > 0 ? "warning" : "info", ctx);
	}

	/** One line on the version, for `/pager status`. How it updates is a setting, listed under it. */
	private versionLine(): string {
		const updater = this.updater!;
		if (!updater.managed) return `${updater.running}, from a source checkout`;
		const latest = updater.cachedLatest();
		return latest && isNewer(latest, updater.running) ? `${updater.running} · ${latest} is out: /pager update installs it` : updater.running;
	}

	/** Every setting as it stands: what it's set to, what it would be untouched, and what that means right now. */
	private settingRows(): SettingRow[] {
		const settings = this.state.settings();
		const defaults = defaultSettings();
		const running: Settings = this.state.config;
		const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
		return SETTING_KEYS.map(key => {
			const command = SETTING_COMMANDS[key];
			// A window keeps the name and port it started with, so a change in the file is still on its way here.
			const waiting = RESTART_SETTINGS.includes(key) && !same(settings[key], running[key]);
			return {
				key,
				label: command ? `/pager ${command}` : key,
				now: settingValue(key, settings[key]),
				standard: settingValue(key, defaults[key]),
				changed: !same(settings[key], defaults[key]),
				note: waiting ? `after a restart (still ${settingValue(key, running[key])} here)` : this.settingNote(key, settings),
			};
		});
	}

	/** What a setting's value means right now. Kept to about 34 characters, so a row doesn't wrap at 80 columns. */
	private settingNote(key: SettingKey, settings: Settings): string {
		switch (key) {
			case "listen":
				return LISTEN_NOTES[settings.listen] ?? (isTailscaleAddress(settings.listen) ? "this Tailscale address only" : "this address only");
			case "prompts": {
				const allowed = this.allowedLabels();
				if (settings.prompts) return allowed.length > 0 ? `${listNames(allowed)} may send them` : "nobody allowed yet: /pager allow";
				return allowed.length > 0 ? `allowed when on: ${listNames(allowed)}` : "no device may send one";
			}
			case "summaries":
				if (!settings.summaries) return "rows show the agent's last words";
				return settings.summaryModel ? "written by your summaryModel" : "written by a small model";
			case "updates":
				if (this.updater && !this.updater.managed) return "a checkout updates by git pull";
				return settings.updates === "auto" ? "new versions install on their own" : settings.updates === "notify" ? "says when a new version is out" : "never checks; /pager update does";
			case "summaryModel":
				return settings.summaryModel ? "writes the session summaries" : "a small model is picked for you";
			case "pushPreview":
				return settings.pushPreview ? "banners quote the question" : "banners don't quote the question";
			case "finishBannerSeconds":
				return settings.finishBannerSeconds > 0 ? "banner when a longer run finishes" : "no banner when a run finishes";
			case "port":
				return "where your devices connect";
			case "answerWindowSeconds":
				return settings.answerWindowSeconds > 0 ? "when Oh My Pi's timeout is unknown" : "questions wait as long as it takes";
			case "launchCommands":
				return settings.launchCommands ? "starts sessions from your iPhone" : "finds omp or pi on PATH";
			case "hostName": {
				// Its default is this computer's own name, which the row only spells out when the two differ.
				const standard = defaultSettings().hostName;
				return settings.hostName === standard ? "the name your devices show" : `your devices show it; default ${settingValue(key, standard)}`;
			}
		}
	}

	/** The devices allowed to prompt, by the label `/pager allow` knows each by. */
	private allowedLabels(): string[] {
		const devices = this.state.devices();
		return devices.filter(device => device.prompts?.allowed).map(device => deviceLabel(device, devices));
	}

	/** The settings part of `/pager status`: one row each, with what it is now and what it is by default. */
	private settingsLines(): string[] {
		const rows = this.settingRows();
		const head: SettingRow = { key: "listen", label: "", now: "Now", standard: "Default", changed: false, note: "" };
		// The name gets a row of its own shape, last: it is the one long value nearly everyone has, and in the
		// columns it would push every row's note past the edge of a narrow terminal.
		const name = rows.find(row => row.key === "hostName")!;
		const columns = rows.filter(row => row !== name);
		const widths = (["label", "now", "standard"] as const).map(column => Math.max(...[head, ...columns].map(row => row[column].length)));
		const line = (row: SettingRow) => `  ${row.label.padEnd(widths[0]!)}   ${row.now.padEnd(widths[1]!)}   ${row.standard.padEnd(widths[2]!)}   ${row.note}`.trimEnd();
		const changed = rows.filter(countsAsChanged).map(row => row.key);
		return [
			"Settings, shared by every agent window on this computer",
			"",
			line(head),
			...columns.filter(row => row.label.startsWith("/")).map(line),
			"",
			`  Keys in ${path.join(shortFolder(this.state.home), "config.json")}:`,
			...columns.filter(row => !row.label.startsWith("/")).map(line),
			`  ${name.label.padEnd(widths[0]!)}   ${name.now}   ${name.note}`,
			"",
			changed.length > 0
				? `Not at ${changed.length === 1 ? "its default" : "their defaults"}: ${listNames(changed)}. /pager reset puts ${changed.length === 1 ? "it" : "them"} back, and asks first.`
				: "Every setting is at its default.",
		];
	}

	/** What putting `rows` back to their defaults does beyond the values themselves, a sentence each. */
	private resetEffects(rows: readonly SettingRow[]): string[] {
		const keys = rows.map(row => row.key);
		const effects: string[] = [];
		if (keys.includes("listen")) {
			const plan = listenPlan({ listen: defaultSettings().listen, port: this.state.config.port }, this.addresses());
			effects.push(plan.note ? "Tailscale isn't running, so on auto only this computer can connect until it is." : `On auto, your devices reach this computer at ${plan.urls.join(", ")}.`);
		}
		if (keys.includes("prompts")) effects.push("With prompts off, no device can send one until /pager prompts on. The devices you allowed stay allowed.");
		const later = keys.filter(key => RESTART_SETTINGS.includes(key));
		if (later.length > 0) effects.push(`The new ${listNames(later)} ${later.length === 1 ? "applies" : "apply"} once your agent windows restart.`);
		if (keys.includes("port") && this.state.devices().length > 0) effects.push("Your devices saved the old port when they paired, so pair them again after that: /pager pair.");
		return effects;
	}

	/** `/pager reset [setting|all]`: put settings back to their defaults. Never unpairs anything. */
	private async reset(arg: string | undefined, ctx: { ui: PagerUI }): Promise<void> {
		const rows = this.settingRows();
		const changed = rows.filter(countsAsChanged);
		const choice = arg?.toLowerCase();
		if (choice && choice !== "all") {
			const row = rows.find(candidate => candidate.key.toLowerCase() === choice || candidate.label.toLowerCase() === `/pager ${choice}`);
			if (!row) {
				ctx.ui.notify(`🤔 No setting goes by "${arg}". They are ${listNames(rows.map(candidate => candidate.key))}. /pager status shows what each is set to. Nothing changed.`, "warning");
				return;
			}
			if (!row.changed) {
				ctx.ui.notify(`👍 ${row.key} is already at its default (${row.standard}). Nothing changed.`, "info");
				return;
			}
			return this.applyReset([row], ctx);
		}
		if (changed.length === 0) {
			ctx.ui.notify("✨ Every setting is already at its default, so there's nothing to put back.", "info");
			return;
		}
		if (choice === "all") return this.applyReset(changed, ctx);
		const moves = listNames(changed.map(row => `${row.key} from ${row.now} to ${row.standard}`));
		const kept = "Paired devices stay paired, and nothing else is touched.";
		if (!ctx.ui.confirm) {
			ctx.ui.notify(
				[
					`↩️ /pager reset all would put ${count(changed.length, "setting")} back: ${moves}.`,
					...this.resetEffects(changed),
					kept,
					"",
					"Run /pager reset all to do it, or /pager reset <setting> for just one.",
				].join("\n"),
				"info",
			);
			return;
		}
		const agreed = await ctx.ui.confirm(
			`↩️ Put ${count(changed.length, "setting")} back to ${changed.length === 1 ? "its default" : "their defaults"}?`,
			[`That takes ${moves}.`, ...this.resetEffects(changed), kept].join(" "),
		);
		if (!agreed) {
			ctx.ui.notify("👍 Nothing changed. /pager reset <setting> puts back just one.", "info");
			return;
		}
		return this.applyReset(changed, ctx);
	}

	private async applyReset(rows: readonly SettingRow[], ctx: { ui: PagerUI }): Promise<void> {
		const keys = rows.map(row => row.key);
		const effects = this.resetEffects(rows.filter(row => row.key !== "listen"));
		const before = this.bridge.urls();
		// The window that serves devices has to follow a new listen setting, as after /pager listen.
		if (keys.includes("listen")) await this.bridge.listen(defaultSettings().listen);
		this.state.resetSettings(keys);
		const lines = [`↩️ Back to ${rows.length === 1 ? "its default" : "their defaults"}: ${listNames(rows.map(row => `${row.key} (${row.standard})`))}.`, ...effects];
		let level: "info" | "warning" = "info";
		if (keys.includes("listen")) {
			const { urls, warnings } = this.reach();
			lines.push(urls.length > 0 ? `Your devices reach this computer at ${urls.join(", ")}.` : "Your devices can't reach this computer right now.", ...warnings.map(warning => `⚠️  ${warning}`));
			const lost = this.lostAddresses(before, urls);
			if (lost) lines.push(lost);
			if (warnings.length > 0 || urls.length === 0) level = "warning";
		}
		ctx.ui.notify(lines.join("\n"), level);
	}

	/** What to do about paired devices that knew this computer at an address it no longer serves; undefined when none did. */
	private lostAddresses(before: readonly string[], urls: readonly string[]): string | undefined {
		const lost = before.filter(url => !urls.includes(url));
		if (this.state.devices().length === 0 || lost.length === 0 || urls.length === 0) return undefined;
		return `Devices paired at ${listNames(lost)} can't use ${lost.length === 1 ? "it" : "those"} now. If one can't connect, run /pager pair and scan again.`;
	}

	/** `/pager update [auto|notify|off]`: get the latest version now, or choose how updates happen. */
	private async update(arg: string | undefined, ctx: { ui: PagerUI }): Promise<void> {
		const updater = this.updater;
		if (!updater) {
			ctx.ui.notify("🤷 Updating isn't available in this window.", "warning");
			return;
		}
		const choice = arg?.toLowerCase();
		if (choice && UPDATE_MODES.includes(choice as UpdateMode)) {
			this.state.updateConfig({ updates: choice as UpdateMode });
			const words: Record<UpdateMode, string> = {
				auto: "🔄 Updates install on their own now. Each agent window checks npm when it starts (at most every few hours) and installs what's new; restart to load it.",
				notify: "🔔 Pied Pager will say when a new version is out and leave installing to you: /pager update.",
				off: "🔕 Updates are off. Pied Pager won't ask npm for new versions. /pager update still checks when you ask.",
			};
			ctx.ui.notify(words[choice as UpdateMode], "info");
			return;
		}
		if (choice) {
			ctx.ui.notify(`🤔 /pager update takes auto, notify or off, not "${arg}". On its own it updates now.`, "warning");
			return;
		}
		if (!updater.managed) {
			ctx.ui.notify(
				[
					`🛠️ This is Pied Pager ${updater.running} from a source checkout, so npm doesn't update it. To get the latest:`,
					"",
					`  cd ${path.dirname(updater.root)} && git pull && ${path.join(updater.root, "setup.sh")}`,
					"",
					restartHint(updater.harness),
				].join("\n"),
				"info",
			);
			return;
		}
		const check = await updater.check(true);
		if (!check.latest) {
			ctx.ui.notify(`📡 Couldn't reach npm to look for a new version (${check.error ?? "no answer"}). You have ${check.installed}. Try again in a bit, or run ${manualCommand(updater.harness)} in a terminal.`, "warning");
			return;
		}
		if (!isNewer(check.latest, check.installed)) {
			ctx.ui.notify(
				isNewer(check.installed, check.running)
					? `📟 Pied Pager ${check.installed} is already installed. ${restartHint(updater.harness)}`
					: `✨ You're up to date: Pied Pager ${check.running} is the latest.`,
				"info",
			);
			return;
		}
		ctx.ui.notify(`⏳ Installing Pied Pager ${check.latest} (you have ${check.installed})…`, "info");
		const outcome = await updater.install();
		if (outcome === "busy") {
			ctx.ui.notify("⏳ Another agent window is installing the update right now. Give it a minute, then restart this one.", "info");
			return;
		}
		if (outcome.ok && outcome.version && !isNewer(check.latest, outcome.version)) {
			ctx.ui.notify(`🎉 Updated Pied Pager to ${outcome.version}. ${restartHint(updater.harness)}`, "info");
			return;
		}
		ctx.ui.notify(
			[
				`😕 Updating to ${check.latest} didn't work.${outcome.output ? " The installer said:" : ""}`,
				...(outcome.output ? ["", ...outcome.output.split("\n").slice(-8).map(line => `  ${line}`)] : []),
				"",
				`Try it in a terminal: ${manualCommand(updater.harness)}`,
			].join("\n"),
			"error",
		);
	}

	/** Where devices reach this computer right now, and what's in the way, from whichever window serves them. */
	private reach(): { urls: string[]; warnings: string[] } {
		const status = this.bridge.status();
		const warnings: string[] = [];
		if (status.role === "leader") {
			if (status.error) warnings.push(status.error);
			if (status.note) warnings.push(status.note);
		} else if (status.role === "follower") {
			if (status.note) warnings.push(status.note);
		} else {
			warnings.push(status.error ?? "Lost touch with the agent window that serves devices. Retrying on its own.");
		}
		return { urls: status.role === "offline" ? [] : status.urls, warnings };
	}

	/** `/pager listen [setting]`: which network devices reach this computer on. */
	private async listen(arg: string | undefined, ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const current = this.state.listenSetting();
		const addresses = this.addresses();
		if (!arg) {
			const { urls, warnings } = this.reach();
			const rows: [string, string][] = [
				...LISTEN_MODES.map(({ mode, meaning }) => [mode, meaning] as [string, string]),
				...addresses.map(address => [address, addressMeaning(address)] as [string, string]),
			];
			ctx.ui.notify(
				[
					`📡 Listening: ${current} · ${urls.length > 0 ? `reachable at ${urls.join(", ")}` : "devices can't reach this computer right now"}`,
					...warnings.map(warning => `⚠️  ${warning}`),
					"",
					...table(rows.map(([setting, meaning]) => [setting === current ? `${setting} ✓` : setting, meaning])),
					"",
					"Change it with /pager listen <setting>. Every agent window here follows, no restart needed.",
				].join("\n"),
				warnings.length > 0 ? "warning" : "info",
			);
			return;
		}
		const lower = arg.toLowerCase();
		const mode = LISTEN_MODES.find(choice => choice.mode === lower);
		const setting = mode?.mode ?? arg;
		if (!mode && !addresses.includes(arg) && arg !== "127.0.0.1") {
			const own = addresses.length > 0 ? ` Its addresses: ${listNames(addresses)}.` : "";
			const why = /^\d{1,3}(\.\d{1,3}){3}$/.test(arg) ? `This computer has no address ${arg}.${own}` : `/pager listen takes ${new Intl.ListFormat("en", { type: "disjunction" }).format([...LISTEN_MODES.map(choice => choice.mode), "one of this computer's addresses"])}, not "${arg}".${own}`;
			ctx.ui.notify(`🤔 ${why} Nothing changed.`, "warning");
			return;
		}
		const before = this.bridge.urls();
		// The same setting again still tries to open a device port that couldn't open before.
		if (setting !== current || before.length === 0) await this.bridge.listen(setting);
		const { urls, warnings } = this.reach();
		const lines = [
			`📡 ${setting === current ? "Already" : "Now"} listening on ${setting}: ${listenMeaning(setting)}.`,
			urls.length > 0 ? `Your devices reach this computer at ${urls.join(", ")}.` : "Your devices can't reach this computer right now.",
		];
		if (setting !== current) lines.push("Every agent window here follows; no restart needed.");
		if (warnings.length > 0) lines.push("", ...warnings.map(warning => `⚠️  ${warning}`));
		// A device keeps the addresses it paired with; one that lost them all needs to pair again.
		const lost = this.lostAddresses(before, urls);
		if (lost) lines.push("", lost);
		ctx.ui.notify(lines.join("\n"), warnings.length > 0 || urls.length === 0 ? "warning" : "info");
	}

	/** One line on session summaries, for `/pager summaries`. */
	private summariesLine(): string {
		if (!this.state.summariesOn()) return "off: rows show the agent's own last words";
		const model = this.state.summaryModel();
		return model ? `on, written by ${model}` : "on, written by a small model (OMP's tiny or smol role; on Pi the cheapest one)";
	}

	/** `/pager summaries [on|off]`: the two lines under each session on your devices. */
	private async summaries(arg: string | undefined, ctx: { ui: PagerUI }): Promise<void> {
		const choice = arg?.toLowerCase();
		if (choice === "on" || choice === "off") {
			this.state.updateConfig({ summaries: choice === "on" });
			ctx.ui.notify(
				choice === "on"
					? "📝 Summaries are on. When a session settles, a small model sums it up in two lines for your devices. Each one costs a fraction of a cent on your own provider."
					: "🤫 Summaries are off. No model calls from Pied Pager; each session shows the first sentence of the agent's last reply instead. /pager summaries on brings them back.",
				"info",
			);
			return;
		}
		if (arg) {
			ctx.ui.notify(`🤔 /pager summaries takes on or off, not "${arg}".`, "warning");
			return;
		}
		ctx.ui.notify(
			[
				`📝 Summaries: ${this.summariesLine()}.`,
				"",
				"Your devices list every session here with two lines on where it stands. The digest a model reads holds prompts, replies and file names, never tool output, and goes only to the provider the session already uses.",
				"",
				this.state.summariesOn() ? "Turn them off: /pager summaries off" : "Turn them on: /pager summaries on",
				`Pick the model: set "summaryModel" (provider/id) in ${path.join(this.state.home, "config.json")}`,
			].join("\n"),
			"info",
		);
	}

	/** The plain warning before anything lets a device prompt. */
	private static readonly PROMPT_POWER =
		"A prompt from an allowed device can do whatever a prompt typed here can, including running commands, and it can start a new session in a folder you've worked in here (/pager projects). Each one needs Face ID on the phone (an Apple Watch has to be unlocked on your wrist), shows up in this terminal, and lands in /pager log.";

	/** One line on prompts, for `/pager prompts`. */
	private promptsLine(): string {
		const allowed = this.allowedLabels();
		if (!this.state.promptsOn()) return allowed.length > 0 ? `off (${listNames(allowed)} allowed once they're back on)` : "off";
		return allowed.length > 0 ? `on for ${listNames(allowed)}` : "on, but no device is allowed yet";
	}

	/** `/pager allow <name>` and `/pager disallow <name>`. */
	private allow(query: string, allowed: boolean, ctx: { ui: PagerUI }): void {
		const devices = this.state.devices();
		const label = (device: PairedDevice) => deviceLabel(device, devices);
		const names = devices.map(label);
		const paired = names.length > 0 ? ` Paired now: ${listNames(names)}.` : " Nothing is paired yet: /pager pair comes first.";
		const verb = allowed ? "allow" : "disallow";
		if (!query) {
			ctx.ui.notify(`Which device? /pager ${verb} <name or id>.${paired}`, "warning");
			return;
		}
		const { changed, ambiguous } = this.state.allowPrompts(query, allowed);
		if (ambiguous.length > 0) {
			const labels = ambiguous.map(label);
			ctx.ui.notify(
				`${ambiguous.length} paired devices go by "${query.trim()}": ${listNames(labels)}. Which one? Say /pager allow ${labels[0]}, for example. Nothing changed yet. If one of them isn't yours, /pager unpair it by the same label.`,
				"warning",
			);
			return;
		}
		if (changed.length === 0) {
			ctx.ui.notify(`No paired device goes by "${query}".${paired}`, "warning");
			return;
		}
		const who = listNames(changed.map(label));
		if (!allowed) {
			ctx.ui.notify(`🔇 ${who} can't send prompts anymore. Questions and answers work as before. /pager allow ${label(changed[0]!)} undoes it.`, "info");
			return;
		}
		const turnedOn = !this.state.promptsOn();
		if (turnedOn) this.state.updateConfig({ prompts: true });
		const waitingForKey = changed.filter(device => !device.prompts?.key).map(label);
		const lines = [
			`🎙️ ${who} can now send prompts to your sessions here${turnedOn ? " (prompts are on for this computer now)" : ""}.`,
			"",
			`⚠️  ${PagerCommands.PROMPT_POWER}`,
			"",
			"Changed your mind? /pager disallow <name> for one device, /pager prompts off for all of them.",
		];
		if (waitingForKey.length > 0) {
			lines.push("", `The first prompt from ${listNames(waitingForKey)} hands this computer its prompt key, after Face ID (an Apple Watch: unlocked on your wrist).`);
		}
		ctx.ui.notify(lines.join("\n"), "info");
	}

	/** `/pager prompts [on|off]`. */
	private prompts(arg: string | undefined, ctx: { ui: PagerUI }): void {
		const choice = arg?.toLowerCase();
		if (choice === "off") {
			this.state.updateConfig({ prompts: false });
			ctx.ui.notify("🔇 Prompts are off. No device can send one to this computer now; answering questions still works. /pager prompts on brings them back for the devices you allowed.", "info");
			return;
		}
		if (choice === "on") {
			this.state.updateConfig({ prompts: true });
			const allowed = this.state.devices().filter(device => device.prompts?.allowed);
			ctx.ui.notify(
				[
					`🎙️ Prompts are on. ${allowed.length > 0 ? `${listNames(allowed.map(device => device.name))} can send them.` : "Next: /pager allow <name> for the iPhone that may send them."}`,
					"",
					`⚠️  ${PagerCommands.PROMPT_POWER}`,
				].join("\n"),
				"info",
			);
			return;
		}
		if (arg) {
			ctx.ui.notify(`🤔 /pager prompts takes on or off, not "${arg}".`, "warning");
			return;
		}
		const devices = this.state.devices();
		const rows = devices.map(device => [device.name, device.prompts?.allowed ? (device.prompts.key ? "allowed" : "allowed, waiting for the app to send its key") : "answers only"] as const);
		ctx.ui.notify(
			[
				`🎙️ Prompts: ${this.promptsLine()}.`,
				...(rows.length > 0 ? ["", ...table(rows)] : []),
				"",
				"Let an iPhone send prompts by voice: /pager allow <name>. Stop all of them at once: /pager prompts off.",
				"The last ones that came in: /pager log.",
			].join("\n"),
			"info",
		);
	}

	/** `/pager sudo [setup|off|status]`: letting an iPhone approve the sudos agents run. */
	private async sudo(args: string[], ctx: { ui: PagerUI }): Promise<void> {
		const [sub = "status", ...rest] = args;
		const choice = sub.toLowerCase();
		if (!["setup", "on", "off", "status"].includes(choice)) {
			ctx.ui.notify(`🤔 /pager sudo takes setup, off or status, not "${sub}".`, "warning");
			return;
		}
		if (choice === "off") return this.sudoOff(ctx);
		if (!this.sudoSystem.supported) {
			ctx.ui.notify("🔐 Remote Sudo needs a Mac with macOS 14 or later. Here, sudo keeps asking for the password in the terminal.", "warning");
			return;
		}
		if (choice === "status") return this.sudoStatus(ctx);
		return this.sudoSetup(rest.join(" "), ctx);
	}

	/** Where Remote Sudo stands: what setup installed, whether it's ours, and which paired device holds the key. */
	private async sudoState(): Promise<{ kind: "none" } | { kind: "installed"; device: PairedDevice } | { kind: "repair"; why: string }> {
		const said = await this.sudoSystem.check();
		if (said === "off") return { kind: "none" };
		if (!said.startsWith("on ")) return { kind: "repair", why: said.replace(/^repair /, "") };
		const installed = installedSudo(this.sudoSystem.settingsFile, this.sudoSystem.uid);
		if (installed?.hostId !== this.state.config.hostId || installed.socket !== sudoSocketPath(this.state.home)) {
			return { kind: "repair", why: "Sudo was set up for a different Pied Pager folder on this Mac." };
		}
		const device = this.state.devices().find(paired => paired.sudo && installed.keys.includes(keyHex(paired.sudo.key)));
		return device ? { kind: "installed", device } : { kind: "repair", why: "The key sudo trusts belongs to no iPhone paired now. Remote Sudo was set up again on the iPhone, or the phone was unpaired." };
	}

	/** The devices that sent a sudo key, and so finished the iPhone's half of setup. */
	private sudoPhones(): PairedDevice[] {
		return this.state.devices().filter(device => device.sudo);
	}

	private static readonly SUDO_ON_PHONE = "On your iPhone, open Computers › Remote Sudo and tap Set up. Then run /pager sudo setup here.";

	private async sudoStatus(ctx: { ui: PagerUI }): Promise<void> {
		const state = await this.sudoState();
		const on = this.state.sudoOn();
		const say = (lines: string[], level: "info" | "warning" = "info") => ctx.ui.notify(lines.join("\n"), level);
		if (state.kind === "repair") {
			return say([`🔐 Remote Sudo needs repair: ${state.why}`, "", "Sudo asks for your password meanwhile. /pager sudo setup puts it right, and /pager sudo off removes it."], "warning");
		}
		if (state.kind === "installed") {
			const { device } = state;
			const name = deviceLabel(device, this.state.devices());
			if (!on) return say([`🔐 Remote Sudo is paused: your iPhone isn't asked, and sudo wants your password. ${name}'s key is still installed.`, "", "/pager sudo setup starts it again. /pager sudo off shows how to remove it."]);
			return say([
				`🔐 Remote Sudo is on. When an agent's sudo needs you, ${name} asks for Face ID.`,
				"",
				...table([["Key", sudoFingerprint(device.sudo!.key)]]),
				"",
				"Your own sudo in a terminal still asks for your password. Turn this off with /pager sudo off.",
			]);
		}
		if (!on) return say(["🔐 Remote Sudo is off. When an agent's command needs sudo, it stops at the password.", "", `Want to approve those with Face ID, from anywhere? ${PagerCommands.SUDO_ON_PHONE}`]);
		if (this.sudoPhones().length === 0) return say([`🔐 Remote Sudo is waiting for your iPhone. ${PagerCommands.SUDO_ON_PHONE}`]);
		say(["🔐 Remote Sudo is waiting for one command in Terminal. /pager sudo setup shows it."]);
	}

	/** Shows the setup command. Nothing here ever runs it: that takes the person and their password. */
	private async sudoSetup(query: string, ctx: { ui: PagerUI }): Promise<void> {
		const system = this.sudoSystem;
		const phones = this.sudoPhones();
		const label = (device: PairedDevice) => deviceLabel(device, this.state.devices());
		const matches = query ? matchDevices(phones, query) : phones;
		if (query && matches.length === 0) {
			const have = phones.length > 0 ? ` Ready: ${listNames(phones.map(label))}.` : "";
			ctx.ui.notify(`No device called "${query}" has set up Remote Sudo.${have} ${PagerCommands.SUDO_ON_PHONE}`, "warning");
			return;
		}
		if (matches.length > 1) {
			ctx.ui.notify(`🔐 ${count(matches.length, "device")} could approve sudo: ${listNames(matches.map(label))}. Pick one: /pager sudo setup ${label(matches[0]!)}, for example.`, "warning");
			return;
		}
		const [device] = matches;
		if (!device) {
			this.state.updateConfig({ sudo: true });
			ctx.ui.notify(this.state.devices().length > 0 ? `🔐 First, your iPhone. ${PagerCommands.SUDO_ON_PHONE}` : "🔐 First, pair your iPhone: /pager pair. Then open Computers › Remote Sudo on it and tap Set up.", "info");
			return;
		}
		const state = await this.sudoState();
		if (state.kind === "installed" && state.device.deviceId === device.deviceId) {
			this.state.updateConfig({ sudo: true });
			ctx.ui.notify(`🔐 Remote Sudo is on for ${label(device)}. When an agent's sudo needs you, it asks for Face ID there.`, "info");
			return;
		}
		if (!system.hasModule()) {
			ctx.ui.notify("🔐 This copy of Pied Pager comes without the signed sudo module, which only the npm package has. Install that one, then run /pager sudo setup again.", "warning");
			return;
		}
		const socket = sudoSocketPath(this.state.home);
		if (Buffer.byteLength(socket) > SOCKET_PATH_MAX) {
			ctx.ui.notify(`🔐 ${this.state.home} is too long a path for sudo to reach. Set PIED_PAGER_HOME to a shorter folder, pair again, then run /pager sudo setup.`, "warning");
			return;
		}
		this.state.updateConfig({ sudo: true });
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the module's settings take none.
		const hostName = this.state.config.hostName.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "This Mac";
		const command = this.sudoCommand("sudo-setup", ["install", "--host-id", this.state.config.hostId, "--host-name", hostName, "--socket", socket, "--key", keyHex(device.sudo!.key)]);
		const copied = await system.copy(command);
		ctx.ui.notify(
			[
				`🔐 One command, and ${label(device)} can approve sudo for your agents.`,
				"",
				"  1. Check that the iPhone shows this same code under Computers › Remote Sudo:",
				`     ${sudoFingerprint(device.sudo!.key)}`,
				`  2. Open Terminal, ${copied ? "paste (the command is on your clipboard)" : "copy the command below into it"}, and type your password:`,
				"",
				command,
				"",
				"It asks you to compare the code once more. It adds one line to /etc/pam.d/sudo_local and two files in /Library/PiedPager; no password is stored or sent.",
				"⚠️  Whoever holds that iPhone's Face ID can then approve sudo here. /pager sudo off undoes it.",
			].join("\n"),
			"info",
		);
	}

	/** `/pager projects` and `/pager projects forget <name>`: the folders a device can start a session in. */
	private projectList(args: string[], ctx: { ui: PagerUI }): void {
		const action = args[0]?.toLowerCase();
		if (action === "forget" || action === "remove") {
			const query = args.slice(1).join(" ");
			if (!query) {
				ctx.ui.notify("Which folder? /pager projects forget <name>, with a name from /pager projects.", "warning");
				return;
			}
			const gone = this.projects.forget(query);
			if (gone.length === 0) {
				ctx.ui.notify(`No folder on the list goes by "${query}". /pager projects shows the ones that are.`, "warning");
				return;
			}
			ctx.ui.notify(
				`🧹 Forgot ${listNames(gone.map(project => project.path))}. Your iPhone won't offer ${gone.length === 1 ? "it" : "them"} anymore. Run an agent there again and ${gone.length === 1 ? "it's" : "they're"} back.`,
				"info",
			);
			return;
		}
		if (action) {
			ctx.ui.notify(`🤔 /pager projects takes forget <name>, or nothing to see the list. Not "${args.join(" ")}".`, "warning");
			return;
		}
		const projects = this.projects.list();
		if (projects.length === 0) {
			ctx.ui.notify("📂 No folders yet. Each folder you run Oh My Pi or Pi in lands here, and then your iPhone can start a session in it.", "info");
			return;
		}
		const agents = (kinds: readonly string[]) => listNames(kinds.map(kind => (kind === "omp" ? "Oh My Pi" : "Pi")));
		ctx.ui.notify(
			[
				"📂 Folders your iPhone can start a session in, latest first",
				"",
				...table(projects.map(project => [project.name, `${project.path} · ${agents(project.agents)} · used ${sinceDay(project.lastUsedAt)}`] as const)),
				"",
				`These are the folders an agent ran in here in the last 90 days. Your iPhone sees the names, never the paths. ${this.startLine()}`,
				"Take one off the list: /pager projects forget <name>.",
			].join("\n"),
			"info",
		);
	}

	/**
	 * A command for the person to run, short enough that an agent's window shows it on one line: a window wraps a
	 * long one, and copied from there it comes with line breaks that cut it off. So the words go in a file of
	 * Pied Pager's own. That trusts nothing new: this plugin wrote the command either way, and before anything is
	 * installed setup.sh shows the key's code to compare with the iPhone's.
	 */
	private sudoCommand(name: string, args: string[]): string {
		const file = path.join(this.state.home, name);
		const temp = `${file}.${process.pid}.tmp`;
		const words = ["/bin/bash", this.sudoSystem.setupScript, ...args].map(shellQuote).join(" ");
		fs.writeFileSync(temp, `# Written by /pager sudo, for you to run with sudo in Terminal.\nexec ${words}\n`, { mode: 0o600 });
		fs.renameSync(temp, file);
		return `sudo /bin/bash ${shellPath(file)}`;
	}

	private async sudoOff(ctx: { ui: PagerUI }): Promise<void> {
		this.state.updateConfig({ sudo: false });
		if (!this.sudoSystem.supported || (await this.sudoSystem.check()) === "off") {
			ctx.ui.notify("🔐 Remote Sudo is off, and nothing of it is installed. Sudo asks for your password, as always.", "info");
			return;
		}
		const command = this.sudoCommand("sudo-remove", ["remove"]);
		const copied = await this.sudoSystem.copy(command);
		ctx.ui.notify(
			[
				"🔐 Remote Sudo is off. Your iPhone won't be asked again, and sudo wants your password.",
				"",
				`To take it out of sudo as well, ${copied ? "paste this into Terminal (it's on your clipboard)" : "run this in Terminal"}:`,
				"",
				command,
				"",
				"Do that before uninstalling Pied Pager. Changed your mind? /pager sudo setup.",
			].join("\n"),
			"info",
		);
	}

	/** Who can start a session right now, in a sentence. */
	private startLine(): string {
		const allowed = this.allowedLabels();
		if (allowed.length === 0) return "No device may start one yet: /pager allow <name> lets an iPhone or Apple Watch send prompts and start sessions.";
		if (!this.state.promptsOn()) return `Prompts are off, so nothing starts until /pager prompts on.`;
		return `${listNames(allowed)} can start one, with Face ID each time (an Apple Watch: unlocked on your wrist).`;
	}

	/** Follow one task, stop following it, or say where it stands. */
	private async follow(action: string | undefined, ctx: { ui: PagerUI; window?: PagerWindow }): Promise<void> {
		const { ui, window } = ctx;
		const { follower } = this;
		if (action === "off" || action === "stop") {
			const was = follower?.off() ?? false;
			ui.notify(was ? "👋 No longer following this task. The agent carries on as usual." : "Nothing is being followed here. /pager follow starts it.", "info");
			return;
		}
		if (action !== undefined && action !== "on") {
			ui.notify("🤔 That's /pager follow to start, or /pager follow off to stop.", "warning");
			return;
		}
		if (!follower || !window || !ui.confirm || window.followProblem === "unlisted") {
			ui.notify("🧭 Follow through needs an agent window in your terminal, one your devices list under Sessions. Open one there and try again.", "warning");
			return;
		}
		if (follower.folder) {
			const where = shortFolder(follower.folder);
			ui.notify(
				follower.active
					? `🧭 Following the task in ${where}. If the agent stops short, I'll send it back to what's missing. /pager follow off ends it.`
					: `🧭 Ready to follow a task in ${where}, starting with your next prompt. /pager follow off calls it off.`,
				"info",
			);
			return;
		}
		if (window.followProblem === "old_agent") {
			ui.notify("🧭 This version of your agent can't be sent back to work as it stops, so there's nothing to follow with. Update it, restart this window and try again.", "warning");
			return;
		}
		if (!this.state.plusLive()) {
			ui.notify("🧭 Follow through is part of Plus, and no device paired here has said it's active. If you have Plus (or just renewed), open Pied Pager on your iPhone once so this computer hears about it, then try again.", "warning");
			return;
		}
		const target = await followTarget(window.cwd);
		if (typeof target === "string") {
			ui.notify(FOLLOW_PROBLEMS[target](shortFolder(window.cwd)), "warning");
			return;
		}
		const agreed = await ui.confirm(
			`🧭 Follow a task in ${shortFolder(target.folder)}?`,
			`Say what you want done and wander off. The agent picks the checks that prove it, and if it stops before they pass I'll send it back, for as long as that helps. Each time costs an extra agent turn, ${MAX_CONTINUATIONS} at most. It gets no new permissions.`,
		);
		if (!agreed) {
			ui.notify("👍 Not following anything. The agent carries on as usual.", "info");
			return;
		}
		await window.offerFollowTool?.();
		const running = window.running();
		follower.start(target, running);
		ui.notify(
			[
				running
					? `🧭 Following the task that's under way. Wander off: how it ends shows in Session on your iPhone.`
					: `🧭 Ready. Your next prompt is the task I'll follow, and how it ends shows in Session on your iPhone.`,
				"",
				"Good to know: files your checks write count as a change unless Git ignores them, so ignore coverage and the like. Ignored files (.env, node_modules) aren't compared, so a change there can leave a pass looking current.",
			].join("\n"),
			"info",
		);
	}

	/** `/pager log`: the last prompts, model changes and approvals from devices, newest first. */
	private log(ctx: { ui: PagerUI }): void {
		const entries = readAudit(this.state.home, 15);
		if (entries.length === 0) {
			ctx.ui.notify("📜 Nothing from your devices yet. Once a prompt, a new session or an approval comes in, it's listed here.", "info");
			return;
		}
		const outcome: Record<string, string> = {
			started: "sent",
			queued: "queued",
			stopped: "stopped the run",
			idle: "stop (nothing running)",
			dropped: "the agent didn't take it",
			prompts_off: "refused: prompts off",
			device_not_allowed: "refused: not allowed",
			bad_signature: "refused: bad signature",
			rate_limited: "refused: too many",
			starting: "started a session",
			ended: "ended the session",
			failed: "the session didn't start",
			unknown_project: "refused: folder not on the list",
			agent_unavailable: "refused: agent not installed",
			no_terminal_host: "refused: tmux isn't installed",
			too_many: "refused: five phone-started sessions are open",
			not_launched: "refused: that session started here",
		};
		const sudoOutcome: Record<string, string> = {
			approved: "approved",
			denied: "denied",
			expired: "nobody answered in time",
			withdrawn: "sudo stopped waiting",
		};
		const agentName = { omp: "Oh My Pi", pi: "Pi" } as const;
		const lines = entries.map(entry => {
			const when = new Date(entry.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
			const where = entry.project ? ` → ${promptPreview(entry.project, 40)}` : "";
			const what = entry.kind === "prompt" && entry.text ? `: ${promptPreview(entry.text, 70)}` : "";
			// An approval lists the tool and the choice; what the tool was about to do stays in the session.
			if (entry.kind === "reminder") return `  ${when}  This computer${where} · sent the agent back to finish its task`;
			// A start names the agent; what it was told is the prompt logged right after it.
			if (entry.kind === "launch" && (entry.outcome === "starting" || entry.outcome === "failed")) {
				return `  ${when}  ${entry.device}${where} · ${outcome[entry.outcome]}${entry.agent ? ` (${agentName[entry.agent]})` : ""}`;
			}
			if (entry.kind === "approval") return `  ${when}  ${entry.device}${where} · ${promptPreview(entry.tool ?? "a tool", 30)}: ${promptPreview(entry.choice ?? entry.outcome, 50)}`;
			if (entry.kind === "sudo") return `  ${when}  ${entry.device || "No answer"}${where} · sudo: ${sudoOutcome[entry.outcome] ?? entry.outcome}`;
			if (entry.kind === "model") {
				// The model as the agent names it (`provider/id`), and the thinking level, when each was asked for.
				const model = entry.model ? promptPreview(entry.model, 60) : "";
				const asked = [model, entry.thinking ? `thinking ${entry.thinking}` : ""].filter(Boolean).join(", ");
				if (entry.outcome === "switched") return `  ${when}  ${entry.device}${where} · ${model ? `switched the model to ${asked}` : `set thinking to ${entry.thinking ?? "another level"}`}`;
				const why: Record<string, string> = {
					prompts_off: "prompts off",
					device_not_allowed: "not allowed",
					bad_signature: "bad signature",
					rate_limited: "too many",
					unknown_model: "the agent has no such model",
					no_auth: "not signed in to that model here",
					not_supported: "that window runs an older Pied Pager",
					failed: "the agent couldn't switch",
				};
				return `  ${when}  ${entry.device}${where} · model change refused: ${why[entry.outcome] ?? entry.outcome.replace(/_/g, " ")}${asked ? ` (${asked})` : ""}`;
			}
			if (entry.kind === "compact") {
				const how: Record<string, string> = {
					compacted: "compacted the session",
					cancelled: "started compacting the session, then it was stopped",
					failed: "tried to compact the session, and the agent couldn't",
					nothing_to_compact: "asked to compact the session: nothing to compact yet",
					busy: "compaction refused: the session was busy",
					prompts_off: "compaction refused: prompts off",
					device_not_allowed: "compaction refused: not allowed",
					bad_signature: "compaction refused: bad signature",
					rate_limited: "compaction refused: too many",
					not_supported: "compaction refused: that window runs an older Pied Pager",
				};
				return `  ${when}  ${entry.device}${where} · ${how[entry.outcome] ?? `compaction refused: ${entry.outcome.replace(/_/g, " ")}`}`;
			}
			return `  ${when}  ${entry.device}${where} · ${outcome[entry.outcome] ?? `refused: ${entry.outcome.replace(/_/g, " ")}`}${what}`;
		});
		ctx.ui.notify(["📜 Latest from your devices, newest first", "", ...lines, "", `Everything is in ${this.state.home}/audit.jsonl.`].join("\n"), "info");
	}

	/** One line on push banners, for `/pager status` and `/pager push`. */
	private pushSummary(): string {
		const credentials = this.state.apns();
		const error = this.bridge.pushError;
		const warning = error ? ` · ⚠️  ${error}` : "";
		if (credentials) {
			const ready = this.state.devices().filter(device => device.push).length;
			return `on (key ${credentials.keyId}) · ${count(ready, "device")} listening${warning}`;
		}
		const relayed = this.relayedDevices().length;
		if (relayed === 0) return "not set up yet";
		return `on, through Pied Pager's relay · ${count(relayed, "device")} listening${warning}`;
	}

	/** One line on banners for finished runs, for `/pager push`. */
	private finishLine(): string {
		const seconds = this.state.finishBannerSeconds();
		if (seconds <= 0) return 'no banners from this computer ("finishBannerSeconds" is 0 in config.json)';
		const wanting = (this.state.apns() ? this.state.devices() : this.relayedDevices()).filter(device => device.push?.finished).length;
		if (wanting === 0) return "no device wants banners for these. Turn on When a session finishes in the app, under Computers › Notifications.";
		return `a banner for runs of ${seconds} seconds or more · ${count(wanting, "device")} listening`;
	}

	/** One line on what a banner says, for `/pager push`. */
	private previewLine(): string {
		if (!this.state.pushPreview()) return 'only that something needs you ("pushPreview" is false in config.json)';
		if (this.state.apns()) return "the project, this computer and the question's first line";
		const relayed = this.relayedDevices();
		const sealed = relayed.filter(device => device.push?.previewKey).length;
		if (sealed === 0) return "only that something needs you. To read the question right on the banner, turn on Show the question in banners in the app, under Computers › Notifications.";
		const devices = sealed < relayed.length ? `${sealed} of ${count(relayed.length, "device")}` : count(sealed, "device");
		return `the project, this computer and the question's first line, sealed so the relay can't read a word · ${devices}`;
	}

	/** Devices that can be paged through the relay, for computers without a key of their own. */
	private relayedDevices() {
		return this.state.devices().filter(device => device.push?.relay);
	}

	/** Whether any banner can go out from here at all. */
	private canPush(): boolean {
		return this.state.apns() !== undefined || this.relayedDevices().length > 0;
	}

	private async push(args: string[], ctx: { ui: PagerUI }): Promise<void> {
		const [sub, ...rest] = args;
		if (sub === "setup") return this.pushSetup(rest, ctx);
		if (sub === "test") return this.pushTest(ctx);
		const lines = [`🔔 Push banners: ${this.pushSummary()}`];
		const devices = this.state.devices();
		if (devices.length > 0) {
			lines.push(
				"",
				...table(
					devices.map(device => [
						device.name,
						device.push
							? `listening (${device.push.environment === "development" ? "Xcode build" : "App Store build"}${!this.state.apns() && device.push.relay ? ", via the relay" : ""})`
							: "notifications not turned on in the app yet",
					]),
				),
			);
		}
		if (this.canPush()) lines.push("", `What banners say: ${this.previewLine()}`, `Finished runs: ${this.finishLine()}`);
		if (!this.canPush()) {
			lines.push(
				"",
				"With the App Store app, there's nothing to set up here: turn on notifications in Pied Pager on your iPhone, and banners come through Pied Pager's relay (part of Pied Pager Plus).",
				"",
				"Building the app from source? Then this computer sends banners itself, with an APNs key from your Apple Developer account. Three steps:",
				"",
				"  1. On developer.apple.com, open Certificates, IDs & Profiles → Keys → +.",
				"     Tick Apple Push Notifications service (APNs) and download AuthKey_KEYID.p8.",
				`  2. ${PUSH_USAGE}`,
				"  3. /pager push test",
				"",
				`The full walkthrough: ${PUSH_GUIDE}`,
			);
		} else if (this.state.apns()) lines.push("", "/pager push test sends a test banner. /pager push setup swaps in a new key.");
		else lines.push("", "/pager push test sends a test banner through the relay.");
		ctx.ui.notify(lines.join("\n"), "info");
	}

	private pushSetup(args: string[], ctx: { ui: PagerUI }): void {
		const ids = /^[A-Z0-9]{10}$/;
		const tokens = [...args];
		const last = tokens.at(-1)?.toUpperCase();
		const secondLast = tokens.at(-2)?.toUpperCase();
		let keyId: string | undefined;
		let teamId: string | undefined;
		if (last && secondLast && ids.test(last) && ids.test(secondLast) && tokens.length >= 3) {
			teamId = secondLast;
			keyId = last;
			tokens.splice(-2);
		} else if (last && ids.test(last)) {
			teamId = last;
			tokens.splice(-1);
		}
		const raw = tokens.join(" ").replace(/^["']|["']$/g, "");
		if (!raw || !teamId) {
			ctx.ui.notify(
				[
					`Usage: ${PUSH_USAGE}`,
					"",
					"Your Team ID is the 10-character code under Membership on developer.apple.com.",
					"Tip: drag the .p8 file into the terminal to type its path.",
				].join("\n"),
				"warning",
			);
			return;
		}
		const file = path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
		keyId ??= /AuthKey_([A-Z0-9]{10})\.p8$/i.exec(path.basename(file))?.[1]?.toUpperCase();
		if (!keyId) {
			ctx.ui.notify(
				`The Key ID usually hides in the file name (AuthKey_KEYID.p8), but this one was renamed. Add it at the end:\n${PUSH_USAGE}`,
				"warning",
			);
			return;
		}
		let privateKey: string;
		try {
			privateKey = fs.readFileSync(file, "utf8");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const why =
				code === "ENOENT"
					? "There's no file there. Check the path, or drag the file into the terminal to type it."
					: code === "EISDIR"
						? "That's a folder. Point at the .p8 file inside it."
						: code === "EACCES"
							? "This computer won't let Pied Pager read it. Check the file's permissions."
							: (error as Error).message;
			ctx.ui.notify(`Couldn't read ${file}.\n${why}`, "error");
			return;
		}
		const problem = checkApnsKey(privateKey);
		if (problem) {
			ctx.ui.notify(problem, "error");
			return;
		}
		this.state.saveApns({ teamId, keyId, privateKey });
		ctx.ui.notify(
			[
				`🔑 Got it! Key ${keyId} for team ${teamId} is tucked away in ${path.join(this.state.home, "apns.json")}.`,
				"Pied Pager can now page you even when the app is closed. Try /pager push test.",
				"",
				"You can delete the downloaded .p8 now, or keep it somewhere safe.",
			].join("\n"),
			"info",
		);
	}

	private async pushTest(ctx: { ui: PagerUI }): Promise<void> {
		if (!this.canPush()) {
			ctx.ui.notify("No device has turned on banners yet. Allow notifications in Pied Pager on your iPhone, or see /pager push.", "warning");
			return;
		}
		const reports = await this.bridge.testPush();
		if (reports.length === 0) {
			ctx.ui.notify("No device is listening yet. Open Pied Pager on your iPhone, allow notifications, then try again.", "warning");
			return;
		}
		const lines = reports.map(({ device, result }) => (result.ok ? `  🎵 ${device}: sent` : `  ⚠️  ${device}: ${describeFailure(result)}`));
		const ok = reports.every(report => report.result.ok);
		ctx.ui.notify(
			[ok ? "🎺 Test banner on its way! Check your iPhone." : "Some test banners didn't go out:", "", ...lines].join("\n"),
			ok ? "info" : "warning",
		);
	}

	dispose(): void {
		this.stopPairing?.();
		this.stopPractice?.();
		this.closeSheet?.();
		// A debug run must not outlive the window's session: it would keep asking into a closed book.
		this.stopDebug?.();
	}
}

function describe(device: PairedDevice): [string, string] {
	const push = (device.push ? " · 🔔 banners on" : "") + (device.prompts?.allowed ? " · 🎙️ can prompt" : "") + (device.sudo ? " · 🔐 has a sudo key" : "");
	return [device.name, `${device.deviceId.slice(0, 8)} · paired ${sinceDay(device.pairedAt)}${push}`];
}
