/**
 * Banner previews for pushes that go through Pied Pager's relay. The relay must never be able to read a
 * question, so this computer seals the banner's words for one device and the relay only carries the result.
 *
 * - The key is 32 random bytes the device made for this pairing and sent with its push registration, over the
 *   direct connection. The relay never holds it.
 * - AES-256-GCM, with a random 96-bit nonce per banner.
 * - The words are padded to one fixed size before sealing, so the sealed text's length says nothing about them.
 * - The associated data ties a sealed preview to its banner (this computer, the kind, the question or session),
 *   so it can't be moved onto another one.
 *
 * The app's notification extension opens it and rewrites the banner. When it can't, the relay's own words show.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const PREVIEW_KEY_BYTES = 32;
/** Every preview is padded to exactly this many bytes of UTF-8 before it is sealed. */
export const PREVIEW_PLAIN_BYTES = 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** base64url characters of a sealed preview: nonce, the padded words, tag. Always the same. */
export const PREVIEW_SEALED_LENGTH = Math.ceil(((NONCE_BYTES + PREVIEW_PLAIN_BYTES + TAG_BYTES) * 4) / 3);
/** A project or computer name in a preview is cut to this, so the question's line keeps its room. */
const NAME_MAX = 60;

/** What a device sends as `previewKey`: standard base64 of exactly 32 bytes. */
export const PREVIEW_KEY = /^[A-Za-z0-9+/]{43}=$/;

/** The words of a banner, as the app's notification extension sets them. */
export interface PreviewAlert {
	title: string;
	subtitle?: string;
	body: string;
}

/** Which banner a preview belongs to. The relay sees all three, and none of them says anything about the question. */
export interface PreviewContext {
	hostId: string;
	kind: "question" | "finished" | "test";
	/** The question's `requestId`, the finished session's `sessionRef`, or "" for a test banner. */
	id: string;
}

function associatedData(context: PreviewContext): Buffer {
	return Buffer.from(`PP1-preview\n${context.hostId}\n${context.kind}\n${context.id}`);
}

/** Cuts a name inside a title or subtitle down, on whole characters. */
export function clipName(name: string, max = NAME_MAX): string {
	const characters = [...name];
	return characters.length <= max ? name : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

/** The padded plaintext: `{"v":1,…}` followed by spaces. A body too long for the fixed size loses its end. */
function plaintext(alert: PreviewAlert): Buffer | undefined {
	const encode = (body: string) => Buffer.from(JSON.stringify({ v: 1, title: alert.title, ...(alert.subtitle ? { subtitle: alert.subtitle } : {}), body }));
	let body = [...alert.body];
	let json = encode(alert.body);
	while (json.length > PREVIEW_PLAIN_BYTES && body.length > 1) {
		// Each pass drops at least the overshoot, counted in characters, so this settles in a few rounds.
		body = body.slice(0, Math.max(1, body.length - Math.ceil((json.length - PREVIEW_PLAIN_BYTES) / 4) - 1));
		json = encode(`${body.join("").trimEnd()}…`);
	}
	if (json.length > PREVIEW_PLAIN_BYTES) return undefined;
	return Buffer.concat([json, Buffer.alloc(PREVIEW_PLAIN_BYTES - json.length, " ")]);
}

/**
 * Seals a banner's words for the device that holds `key` (base64). Returns base64url of
 * `nonce || ciphertext || tag`, or nothing when the key is unusable or the words can't be made to fit.
 */
export function sealPreview(alert: PreviewAlert, key: string, context: PreviewContext, nonce: Buffer = randomBytes(NONCE_BYTES)): string | undefined {
	if (!PREVIEW_KEY.test(key) || nonce.length !== NONCE_BYTES) return undefined;
	const plain = plaintext(alert);
	if (!plain) return undefined;
	const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), nonce);
	cipher.setAAD(associatedData(context));
	const sealed = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
	return sealed.toString("base64url");
}

/** Opens a sealed preview the way the app does. For tests; the plugin itself never needs to. */
export function openPreview(sealed: string, key: string, context: PreviewContext): PreviewAlert | undefined {
	try {
		const bytes = Buffer.from(sealed, "base64url");
		if (bytes.length < NONCE_BYTES + TAG_BYTES) return undefined;
		const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "base64"), bytes.subarray(0, NONCE_BYTES));
		decipher.setAAD(associatedData(context));
		decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
		const plain = Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)), decipher.final()]);
		const { v, title, subtitle, body } = JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
		if (v !== 1 || typeof title !== "string" || typeof body !== "string") return undefined;
		return { title, ...(typeof subtitle === "string" ? { subtitle } : {}), body };
	} catch {
		return undefined;
	}
}
