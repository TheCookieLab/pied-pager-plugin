/**
 * `/pager`: pair a phone or watch, list and revoke paired devices, and see whether devices can reach
 * this computer.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { renderUnicodeCompact } from "uqr";
import type { Bridge } from "./hub";
import { checkApnsKey, describeFailure } from "./push";
import type { RequestBook } from "./requests";
import type { HostState, PairedDevice } from "./state";

const WIDGET = "pied-pager-pair";
const POLL_MS = 1000;

const SUBCOMMANDS = [
	{ name: "pair", usage: "pair", description: "Show a code to pair a phone or watch" },
	{ name: "devices", usage: "devices", description: "List paired devices" },
	{ name: "revoke", usage: "revoke <name>", description: "Unpair a device (name or id)" },
	{ name: "status", usage: "status", description: "Where devices can reach this computer" },
	{ name: "push", usage: "push [setup|test]", description: "Push banners and badges on your devices" },
];

const PUSH_USAGE = "/pager push setup <path to AuthKey_KEYID.p8> <TEAMID> [KEYID]";
const PUSH_GUIDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/omp-watch/push-setup.md");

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
}

export const PAGER_USAGE = SUBCOMMANDS.map(sub => `/pager ${sub.usage.padEnd(14)}${sub.description}`).join("\n");

/** What `/pager <argumentPrefix>` completes to: a subcommand, after `revoke` a paired device, after `push` its actions. */
export function pagerCompletions(argumentPrefix: string, devices: readonly PairedDevice[]): AutocompleteItem[] | null {
	const text = argumentPrefix.trimStart().toLowerCase();
	const revoke = /^(revoke|unpair)\s+(.*)$/.exec(text);
	let items: AutocompleteItem[];
	if (revoke) {
		items = devices
			.filter(device => device.name.toLowerCase().startsWith(revoke[2]!) || device.deviceId.startsWith(revoke[2]!))
			.map(device => ({
				value: `${revoke[1]} ${device.name}`,
				label: device.name,
				description: `Paired ${new Date(device.pairedAt).toLocaleDateString()}`,
			}));
	} else if (/^push\s+\S*$/.test(text)) {
		const prefix = text.replace(/^push\s+/, "");
		items = [
			{ value: "push setup ", label: "push setup", description: "Give this computer your APNs key" },
			{ value: "push test", label: "push test", description: "Send a test banner to your devices" },
		].filter(item => item.label.slice(5).startsWith(prefix));
	} else if (/\s/.test(text)) {
		return null;
	} else {
		items = SUBCOMMANDS.filter(sub => sub.name.startsWith(text)).map(sub => ({
			// A trailing space lets the next word's choices come up.
			value: sub.name === "revoke" || sub.name === "push" ? `${sub.name} ` : sub.name,
			label: sub.usage,
			description: sub.description,
		}));
	}
	return items.length > 0 ? items : null;
}

/** The `piedpager://pair?…` URL a device scans. */
export function pairingUrl(offer: {
	hostId: string;
	hostName: string;
	urls: string[];
	code: string;
	keyFingerprint: string;
	expiresAt: string;
}): string {
	const query = new URLSearchParams();
	query.set("hostId", offer.hostId);
	query.set("hostName", offer.hostName);
	for (const url of offer.urls) query.append("url", url);
	query.set("code", offer.code);
	query.set("fp", offer.keyFingerprint);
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

function formatTime(iso: string): string {
	return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export class PagerCommands {
	private stopPairing?: () => void;

	constructor(
		private readonly state: HostState,
		private readonly book: RequestBook,
		private readonly bridge: Bridge,
	) {}

	async run(args: string, ctx: { ui: PagerUI }): Promise<void> {
		const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
		switch (sub) {
			case "pair":
				return this.pair(ctx);
			case "devices":
				return this.devices(ctx);
			case "revoke":
			case "unpair":
				return this.revoke(rest.join(" "), ctx);
			case "status":
				return this.status(ctx);
			case "push":
				return this.push(rest, ctx);
			default:
				ctx.ui.notify(PAGER_USAGE, "info");
		}
	}

	private async pair(ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const urls = this.bridge.urls();
		const status = this.bridge.status();
		if (urls.length === 0) {
			const why = status.role === "leader" ? (status.error ?? status.note) : status.role === "follower" ? status.note : undefined;
			ctx.ui.notify(`Devices cannot reach this computer yet. ${why ?? "Run /pager status for details."}`, "error");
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
			expiresAt,
		});
		const qr = renderUnicodeCompact(url, { ecc: "L", border: 1 }).split("\n");
		const lines = [
			"Scan with Pied Pager on your iPhone to pair it with this computer.",
			"",
			...qr,
			`Or enter code ${code} at ${urls[0]}`,
			`Host key ${this.bridge.keyFingerprint} · code expires ${formatTime(expiresAt)}`,
		];
		const note = status.role === "leader" ? status.note : undefined;
		if (note) lines.push(note);
		lines.push("");
		ctx.ui.setPanel(WIDGET, lines);

		// A device pairing again keeps its id, so a new pairing time counts as well.
		const known = new Map(this.state.devices().map(device => [device.deviceId, device.pairedAt]));
		const deadline = Date.parse(expiresAt);
		const timer = setInterval(() => {
			const added = this.state.devices().filter(device => known.get(device.deviceId) !== device.pairedAt);
			if (added.length > 0) {
				stop();
				ctx.ui.notify(pairedMessage(added.map(device => device.name)), "info");
			} else if (Date.now() > deadline) {
				stop();
				ctx.ui.notify("The pairing code expired. Run /pager pair for a new one.", "warning");
			}
		}, POLL_MS);
		timer.unref?.();
		const stop = () => {
			clearInterval(timer);
			ctx.ui.setPanel(WIDGET, undefined);
			if (this.stopPairing === stop) this.stopPairing = undefined;
		};
		this.stopPairing = stop;
	}

	private devices(ctx: { ui: PagerUI }): void {
		const devices = this.state.devices();
		if (devices.length === 0) {
			ctx.ui.notify("No paired devices. Run /pager pair to add one.", "info");
			return;
		}
		ctx.ui.notify(["Paired devices:", ...devices.map(describe)].join("\n"), "info");
	}

	private revoke(query: string, ctx: { ui: PagerUI }): void {
		if (!query) {
			ctx.ui.notify("Name the device to unpair: /pager revoke <name or id>", "warning");
			return;
		}
		const removed = this.state.revoke(query);
		if (removed.length === 0) {
			ctx.ui.notify(`No paired device matches "${query}". Run /pager devices to see them.`, "warning");
			return;
		}
		ctx.ui.notify(`Unpaired ${removed.map(device => device.name).join(", ")}. It can no longer see or answer questions.`, "info");
	}

	private async status(ctx: { ui: PagerUI }): Promise<void> {
		await this.bridge.start();
		const status = this.bridge.status();
		const lines: string[] = [];
		if (status.role === "leader") {
			lines.push(status.urls.length > 0 ? `Devices connect to ${status.urls.join(", ")}` : "Devices cannot connect.");
			if (status.error) lines.push(status.error);
			if (status.note) lines.push(status.note);
		} else if (status.role === "follower") {
			lines.push("Another agent window on this computer serves devices; this one's questions go through it.");
			if (status.urls.length > 0) lines.push(`Devices connect to ${status.urls.join(", ")}`);
			if (status.note) lines.push(status.note);
		} else lines.push("Not connected. Retrying.");
		const devices = this.state.devices().length;
		lines.push(`${devices} paired ${devices === 1 ? "device" : "devices"} · ${this.book.open().length} open in this session`);
		lines.push(`Host key ${this.bridge.keyFingerprint}`);
		lines.push(this.pushSummary());
		ctx.ui.notify(lines.join("\n"), status.role === "offline" || (status.role === "leader" && status.error) || (status.role === "follower" && status.note) ? "warning" : "info");
	}

	private pushSummary(): string {
		const credentials = this.state.apns();
		if (!credentials) return "Push banners: not set up yet. Run /pager push to see how.";
		const ready = this.state.devices().filter(device => device.push).length;
		const error = this.bridge.pushError;
		return `Push banners: on (key ${credentials.keyId}) · ${ready} ${ready === 1 ? "device" : "devices"} listening${error ? `\n${error}` : ""}`;
	}

	private async push(args: string[], ctx: { ui: PagerUI }): Promise<void> {
		const [sub, ...rest] = args;
		if (sub === "setup") return this.pushSetup(rest, ctx);
		if (sub === "test") return this.pushTest(ctx);
		const lines = [this.pushSummary()];
		for (const device of this.state.devices()) {
			lines.push(`  ${device.name}: ${device.push ? `listening (${device.push.environment === "development" ? "Xcode build" : "App Store build"})` : "notifications not turned on in the app"}`);
		}
		if (!this.state.apns()) {
			lines.push(
				"",
				"To page your iPhone even when Pied Pager is closed, this computer needs an APNs key from your Apple Developer account:",
				"  1. developer.apple.com → Certificates, IDs & Profiles → Keys → +, tick Apple Push Notifications service (APNs), download AuthKey_KEYID.p8.",
				`  2. ${PUSH_USAGE}`,
				"  3. /pager push test",
				`The whole walkthrough is in ${PUSH_GUIDE}.`,
			);
		} else lines.push("", "/pager push test sends a test banner. /pager push setup replaces the key.");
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
			ctx.ui.notify(`Usage: ${PUSH_USAGE}\nThe Team ID is the 10-character code on developer.apple.com under Membership.`, "warning");
			return;
		}
		const file = path.resolve(raw.replace(/^~(?=$|\/)/, os.homedir()));
		keyId ??= /AuthKey_([A-Z0-9]{10})\.p8$/i.exec(path.basename(file))?.[1]?.toUpperCase();
		if (!keyId) {
			ctx.ui.notify(`Couldn't tell the Key ID from the file name. Add it at the end: ${PUSH_USAGE}`, "warning");
			return;
		}
		let privateKey: string;
		try {
			privateKey = fs.readFileSync(file, "utf8");
		} catch {
			ctx.ui.notify(`Couldn't read ${file}.`, "error");
			return;
		}
		const problem = checkApnsKey(privateKey);
		if (problem) {
			ctx.ui.notify(problem, "error");
			return;
		}
		this.state.saveApns({ teamId, keyId, privateKey });
		ctx.ui.notify(
			`🔑 Key ${keyId} for team ${teamId} is tucked away in ${path.join(this.state.home, "apns.json")}. Pied Pager can now page you even when the app is closed. Try /pager push test. (You can delete the downloaded .p8 now, or keep it somewhere safe.)`,
			"info",
		);
	}

	private async pushTest(ctx: { ui: PagerUI }): Promise<void> {
		if (!this.state.apns()) {
			ctx.ui.notify(`This computer has no APNs key yet. Run /pager push for how to add one.`, "warning");
			return;
		}
		const reports = await this.bridge.testPush();
		if (reports.length === 0) {
			ctx.ui.notify("No device is listening yet. Open Pied Pager on your iPhone and allow notifications, then try again.", "warning");
			return;
		}
		const lines = reports.map(({ device, result }) => (result.ok ? `  🎵 ${device}: sent` : `  ${device}: ${describeFailure(result)}`));
		const ok = reports.every(report => report.result.ok);
		ctx.ui.notify([ok ? "Test banner on its way!" : "Some test banners didn't go out:", ...lines].join("\n"), ok ? "info" : "warning");
	}

	dispose(): void {
		this.stopPairing?.();
	}
}

function describe(device: PairedDevice): string {
	return `  ${device.name} (${device.deviceId.slice(0, 8)}) · paired ${new Date(device.pairedAt).toLocaleDateString()}`;
}
