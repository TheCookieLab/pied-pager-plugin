/**
 * P-256 keys and signatures, in the encodings Apple's CryptoKit uses natively: public keys as x9.63
 * uncompressed points (`P256.Signing.PublicKey.x963Representation`), signatures as raw r||s
 * (`P256.Signing.ECDSASignature.rawRepresentation`), both base64.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, randomInt, sign, timingSafeEqual } from "node:crypto";

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
	return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64");
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> | undefined {
	if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) return undefined;
	const decoded = Buffer.from(text, "base64");
	const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
	bytes.set(decoded);
	return bytes;
}

/** A key pair that persists as JWK. */
export interface StoredKeyPair {
	privateJwk: JsonWebKey;
	publicKey: string;
}

export async function generateKeyPair(): Promise<StoredKeyPair> {
	const pair = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]);
	const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	const publicKey = toBase64(await crypto.subtle.exportKey("raw", pair.publicKey));
	return { privateJwk, publicKey };
}

export class Signer {
	private constructor(
		private readonly key: CryptoKey,
		readonly publicKey: string,
	) {}

	static async from(stored: StoredKeyPair): Promise<Signer> {
		const key = await crypto.subtle.importKey("jwk", stored.privateJwk, ALGORITHM, false, ["sign"]);
		return new Signer(key, stored.publicKey);
	}

	async sign(message: string): Promise<string> {
		return toBase64(await crypto.subtle.sign(SIGN, this.key, new TextEncoder().encode(message)));
	}

	/** First 16 hex digits of sha256 over the public key bytes: short enough to show, long enough to check. */
	get fingerprint(): string {
		return keyFingerprint(this.publicKey);
	}
}

export function keyFingerprint(publicKey: string): string {
	return sha256Hex(fromBase64(publicKey) ?? new Uint8Array()).slice(0, 16);
}

const verifyKeys = new Map<string, Promise<CryptoKey | undefined>>();

/** Import an x9.63 public key; undefined when it is not a valid P-256 point. Cached per key. */
export function importPublicKey(publicKey: string): Promise<CryptoKey | undefined> {
	let cached = verifyKeys.get(publicKey);
	if (!cached) {
		const bytes = fromBase64(publicKey);
		cached =
			bytes && bytes.length === 65 && bytes[0] === 4
				? crypto.subtle.importKey("raw", bytes, ALGORITHM, false, ["verify"]).catch(() => undefined)
				: Promise.resolve(undefined);
		verifyKeys.set(publicKey, cached);
		if (verifyKeys.size > 256) verifyKeys.delete(verifyKeys.keys().next().value!);
	}
	return cached;
}

export async function verify(publicKey: string, message: string, signature: string): Promise<boolean> {
	const key = await importPublicKey(publicKey);
	const sig = fromBase64(signature);
	if (!key || !sig || sig.length !== 64) return false;
	try {
		return await crypto.subtle.verify(SIGN, key, sig, new TextEncoder().encode(message));
	} catch {
		return false;
	}
}

/** One DER element: tag, definite length, contents. */
function der(tag: number, content: Uint8Array): Buffer {
	const length = content.length;
	const head =
		length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
	return Buffer.concat([Buffer.from([tag, ...head]), content]);
}

/** UTCTime, good until 2050. */
function utcTime(ms: number): Buffer {
	const iso = new Date(ms).toISOString();
	return der(0x17, Buffer.from(`${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`));
}

/**
 * A self-signed TLS certificate for the host's own signing key, as PEM. Devices trust it because its
 * key is the host key they pinned at pairing, so its name, dates and issuer carry no weight.
 */
export function hostCertificate(stored: StoredKeyPair, now = Date.now()): { cert: string; key: string } {
	const privateKey = createPrivateKey({ key: stored.privateJwk as never, format: "jwk" });
	const ecdsaWithSha256 = der(0x30, der(0x06, Buffer.from("2a8648ce3d040302", "hex")));
	const name = der(0x30, der(0x31, der(0x30, Buffer.concat([der(0x06, Buffer.from("550403", "hex")), der(0x0c, Buffer.from("Pied Pager host"))]))));
	const serial = randomBytes(16);
	serial[0] = (serial[0]! & 0x7f) | 0x40;
	const day = 24 * 60 * 60 * 1000;
	const tbs = der(
		0x30,
		Buffer.concat([
			der(0x02, serial),
			ecdsaWithSha256,
			name,
			der(0x30, Buffer.concat([utcTime(now - day), utcTime(now + 3650 * day)])),
			name,
			createPublicKey(privateKey).export({ type: "spki", format: "der" }),
		]),
	);
	const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
	const certificate = der(0x30, Buffer.concat([tbs, ecdsaWithSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature]))]));
	const base64 = certificate.toString("base64").replace(/.{64}/g, "$&\n");
	return {
		cert: `-----BEGIN CERTIFICATE-----\n${base64.trimEnd()}\n-----END CERTIFICATE-----\n`,
		key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
	};
}

/** Unambiguous alphabet for codes people read off a screen (no 0/O, 1/I/L). */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** An 8-character one-time pairing code, shown as `ABCD-EFGH`. */
export function pairingCode(): string {
	let code = "";
	for (let index = 0; index < 8; index++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Normalize what a person typed: case, spaces and dashes don't matter. */
export function normalizeCode(code: string): string {
	const bare = code.toUpperCase().replace(/[\s-]/g, "");
	return bare.length === 8 ? `${bare.slice(0, 4)}-${bare.slice(4)}` : bare;
}

export function randomToken(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * Proof that a local agent process holds the computer's agent token, bound to both sides' nonces and
 * its role, so the token itself never crosses the loopback socket and a proof can't be replayed or
 * reflected.
 */
export function agentProof(token: string, role: "leader" | "follower", ownNonce: string, peerNonce: string): string {
	return createHmac("sha256", token).update(`PP1-agent-${role}\n${ownNonce}\n${peerNonce}`).digest("base64url");
}

/** Compare secrets without leaking where they differ through timing. */
export function sameSecret(a: unknown, b: string): boolean {
	if (typeof a !== "string") return false;
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}

/** UUIDv7: time-ordered, so request ids sort by creation. */
export function uuidv7(now = Date.now()): string {
	const bytes = randomBytes(16);
	bytes.writeUIntBE(now, 0, 6);
	bytes[6] = (bytes[6]! & 0x0f) | 0x70;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
