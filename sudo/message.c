#include "message.h"

#include <stdio.h>
#include <string.h>

static void put_length(uint8_t *at, size_t length) {
	at[0] = (uint8_t)(length >> 24);
	at[1] = (uint8_t)(length >> 16);
	at[2] = (uint8_t)(length >> 8);
	at[3] = (uint8_t)length;
}

void pp_put(pp_message *message, const void *bytes, size_t length) {
	if (message->failed) return;
	size_t room = PP_MESSAGE_MAX - message->length;
	if (room < 4 || length > room - 4) {
		message->failed = 1;
		return;
	}
	put_length(message->bytes + message->length, length);
	if (length > 0) memcpy(message->bytes + message->length + 4, bytes, length);
	message->length += 4 + length;
}

void pp_put_text(pp_message *message, const char *text) { pp_put(message, text, strlen(text)); }

static void pp_put_pair(pp_message *message, const char *first, const char *second) {
	size_t before = message->length, one = strlen(first), two = strlen(second);
	pp_put(message, first, one);
	if (message->failed) return;
	if (two > PP_MESSAGE_MAX - message->length) {
		message->failed = 1;
		return;
	}
	if (two > 0) memcpy(message->bytes + message->length, second, two);
	message->length += two;
	put_length(message->bytes + before, one + two);
}

void pp_put_number(pp_message *message, uint64_t number) {
	char digits[24];
	snprintf(digits, sizeof digits, "%llu", (unsigned long long)number);
	pp_put_text(message, digits);
}

void pp_begin(pp_message *message, const pp_request *request) {
	size_t tag = sizeof PP_MESSAGE_TAG - 1;
	memset(message, 0, sizeof *message);
	memcpy(message->bytes, PP_MESSAGE_TAG, tag);
	message->length = tag;
	pp_put(message, request->nonce, PP_NONCE_SIZE);
	pp_put_text(message, request->host_id);
	pp_put_text(message, request->host_name);
	pp_put_number(message, request->uid);
	pp_put_text(message, request->user);
	pp_put_text(message, request->service);
	pp_put_text(message, request->folder);
	pp_put_number(message, request->issued_ms);
	pp_put_number(message, request->expires_ms);
	pp_put_text(message, request->input);
	/* "=" and the value, or nothing at all when it isn't set. */
	for (int i = 0; i < PP_VARIABLES; i++) {
		const char *value = request->environment.values[i];
		if (value) pp_put_pair(message, "=", value); else pp_put_text(message, "");
	}
}

int pp_read_environment(const char *area, size_t size, pp_environment *out) {
	static const char *const names[PP_VARIABLES] = {"PATH=", "SHELL=", "HOME=", "EDITOR=", "VISUAL=", "SUDO_EDITOR="};
	memset(out, 0, sizeof *out);
	while (size > 0) {
		size_t length = strnlen(area, size);
		if (length == size) return 0;
		for (int i = 0; i < PP_VARIABLES; i++) {
			size_t name = strlen(names[i]);
			if (length < name || memcmp(area, names[i], name) != 0) continue;
			if (out->values[i]) return 0;
			out->values[i] = area + name;
		}
		area += length + 1;
		size -= length + 1;
	}
	return out->values[PP_PATH] != NULL;
}

static int names_sudo(const char *argument, size_t length) {
	return length >= 4 && memcmp(argument + length - 4, "sudo", 4) == 0 && (length == 4 || argument[length - 5] == '/');
}

int pp_put_arguments(pp_message *message, const char *area, size_t size, size_t count) {
	if (count < 1 || count > PP_ARGUMENTS_MAX || !names_sudo(area, strnlen(area, size))) return 0;
	pp_put_number(message, count);
	for (size_t i = 0; i < count; i++) {
		size_t length = strnlen(area, size);
		if (length == size) return 0; /* no NUL: the argument was cut */
		pp_put(message, area, length);
		area += length + 1;
		size -= length + 1;
	}
	return 1;
}

int pp_find_arguments(const char *block, size_t size, const char *program, const char **area, size_t *area_size, size_t *count) {
	/* int argc, the path that was run, NUL padding, then the arguments. */
	/* Empty leading arguments look just like padding, so the caller compares the result with argv. */
	int argc = 0;
	if (size < sizeof argc) return 0;
	memcpy(&argc, block, sizeof argc);
	if (argc < 1 || argc > PP_ARGUMENTS_MAX) return 0;
	const char *at = block + sizeof argc, *end = block + size;
	size_t path = strnlen(at, (size_t)(end - at));
	if (path == (size_t)(end - at) || strcmp(at, program) != 0) return 0;
	at += path;
	while (at < end && *at == 0) at++;
	*area = at;
	*area_size = (size_t)(end - at);
	*count = (size_t)argc;
	return 1;
}

static int hex_digit(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return c - 'a' + 10;
	return -1;
}

static int read_key(const char *value, size_t length, uint8_t key[PP_KEY_SIZE]) {
	if (length != (size_t)PP_KEY_SIZE * 2) return 0;
	for (size_t i = 0; i < PP_KEY_SIZE; i++) {
		int high = hex_digit(value[i * 2]), low = hex_digit(value[i * 2 + 1]);
		if (high < 0 || low < 0) return 0;
		key[i] = (uint8_t)(high * 16 + low);
	}
	return key[0] == 4; /* an uncompressed point */
}

static int read_uid(const char *value, size_t length, unsigned int *uid) {
	uint64_t number = 0;
	if (length < 1 || length > 10 || (length > 1 && value[0] == '0')) return 0;
	for (size_t i = 0; i < length; i++) {
		if (value[i] < '0' || value[i] > '9') return 0;
		number = number * 10 + (uint64_t)(value[i] - '0');
	}
	if (number == 0 || number > 0xfffffffeu) return 0; /* root needs no approval */
	*uid = (unsigned int)number;
	return 1;
}

static int read_text(const char *value, size_t length, char *out, size_t room) {
	if (length < 1 || length >= room || out[0] != 0) return 0; /* empty, too long, or given twice */
	for (size_t i = 0; i < length; i++)
		if ((unsigned char)value[i] < 0x20 || value[i] == 0x7f) return 0;
	memcpy(out, value, length);
	out[length] = 0;
	return 1;
}

static int complete(const pp_settings *settings) {
	return settings->host_id[0] && settings->host_name[0] && settings->socket_path[0] == '/' && settings->key_count > 0;
}

/*
 * The file, one setting a line, a block for each user:
 *
 *   pied-pager-sudo 1
 *   user 501
 *   host <host ID>
 *   name <computer name>
 *   socket <path>
 *   key <the public key, 130 lowercase hex digits>
 */
int pp_read_settings(const char *text, size_t length, unsigned int uid, pp_settings *out) {
	static const char first[] = "pied-pager-sudo 1\n";
	pp_settings block;
	unsigned int block_uid = 0;
	int found = 0;
	memset(out, 0, sizeof *out);
	memset(&block, 0, sizeof block);
	if (length > PP_CONFIG_MAX || length < sizeof first - 1 || memcmp(text, first, sizeof first - 1) != 0) return 0;
	const char *at = text + sizeof first - 1, *end = text + length;
	while (at < end) {
		const char *stop = memchr(at, '\n', (size_t)(end - at));
		if (!stop) return 0; /* a cut file */
		const char *space = memchr(at, ' ', (size_t)(stop - at));
		if (!space) return 0;
		size_t name = (size_t)(space - at), size = (size_t)(stop - space - 1);
		const char *value = space + 1;
		if (name == 4 && memcmp(at, "user", 4) == 0) {
			if (block_uid && !complete(&block)) return 0;
			if (block_uid == uid && block_uid) *out = block;
			memset(&block, 0, sizeof block);
			if (!read_uid(value, size, &block_uid)) return 0;
			if (block_uid == uid && found++) return 0;
		} else if (!block_uid) {
			return 0;
		} else if (name == 4 && memcmp(at, "host", 4) == 0) {
			if (!read_text(value, size, block.host_id, sizeof block.host_id)) return 0;
		} else if (name == 4 && memcmp(at, "name", 4) == 0) {
			if (!read_text(value, size, block.host_name, sizeof block.host_name)) return 0;
		} else if (name == 6 && memcmp(at, "socket", 6) == 0) {
			if (!read_text(value, size, block.socket_path, sizeof block.socket_path)) return 0;
		} else if (name == 3 && memcmp(at, "key", 3) == 0) {
			if (block.key_count == PP_KEYS_MAX || !read_key(value, size, block.keys[block.key_count])) return 0;
			block.key_count++;
		} else {
			return 0;
		}
		at = stop + 1;
	}
	if (!block_uid || !complete(&block)) return 0;
	if (block_uid == uid) *out = block;
	return found == 1;
}
