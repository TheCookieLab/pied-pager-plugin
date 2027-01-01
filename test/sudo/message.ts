/** The message Remote Sudo signs, written independently of the C module so the two can be checked against each other. */
export interface SudoMessage {
	nonce: Buffer;
	hostId: string;
	hostName: string;
	uid: number;
	user: string;
	service: string;
	folder: string;
	issuedAt: number;
	expiresAt: number;
	/** What the command would read: null, terminal, pipe, file, socket or other. */
	input: string;
	environment: Partial<Record<(typeof VARIABLES)[number], string>>;
	args: Buffer[];
}

/** The variables that can change what sudo runs, in the message's order. */
export const VARIABLES = ["PATH", "SHELL", "HOME", "EDITOR", "VISUAL", "SUDO_EDITOR"] as const;

const TAG = Buffer.from("PP1-sudo\n");

export function encodeSudoMessage(message: SudoMessage): Buffer {
	const parts: Buffer[] = [TAG];
	const put = (value: Buffer | string | number) => {
		const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		parts.push(length, bytes);
	};
	for (const value of [message.nonce, message.hostId, message.hostName, message.uid, message.user, message.service, message.folder]) put(value);
	for (const value of [message.issuedAt, message.expiresAt, message.input]) put(value);
	for (const name of VARIABLES) put(message.environment[name] === undefined ? "" : `=${message.environment[name]}`);
	for (const value of [message.args.length, ...message.args]) put(value);
	return Buffer.concat(parts);
}

export function decodeSudoMessage(bytes: Buffer): SudoMessage {
	if (!bytes.subarray(0, TAG.length).equals(TAG)) throw new Error("not a sudo message");
	const fields: Buffer[] = [];
	for (let at = TAG.length; at < bytes.length; ) {
		const length = bytes.readUInt32BE(at);
		if (at + 4 + length > bytes.length) throw new Error("cut short");
		fields.push(bytes.subarray(at + 4, at + 4 + length));
		at += 4 + length;
	}
	const [nonce, hostId, hostName, uid, user, service, folder, issuedAt, expiresAt, input, ...rest] = fields;
	const variables = rest.splice(0, VARIABLES.length).map(String);
	const [count, ...args] = rest;
	if (!nonce || !count || Number(count) !== args.length) throw new Error("wrong fields");
	return {
		nonce,
		hostId: String(hostId),
		hostName: String(hostName),
		uid: Number(uid),
		user: String(user),
		service: String(service),
		folder: String(folder),
		issuedAt: Number(issuedAt),
		expiresAt: Number(expiresAt),
		input: String(input),
		environment: Object.fromEntries(VARIABLES.flatMap((name, i) => (variables[i] ? [[name, variables[i].slice(1)]] : []))),
		args,
	};
}
