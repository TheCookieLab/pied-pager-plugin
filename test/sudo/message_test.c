/*
 * Checks message.c by itself, built with the address and undefined-behaviour sanitizers.
 *   message_test encode <uid> <issued> <expires> <hex fields: nonce host name user service folder input>
 *     <hex environment, NUL-separated> <hex arguments...>
 *     prints the message in hex, or "refused"
 *   message_test settings <uid>      reads a settings file on stdin and prints what it says, or "refused"
 *   message_test fuzz <rounds>       feeds broken input to every reader
 */
#include "../../sudo/message.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static size_t from_hex(const char *hex, char *out) {
	size_t length = strlen(hex) / 2;
	for (size_t i = 0; i < length; i++) {
		unsigned int byte = 0;
		sscanf(hex + i * 2, "%2x", &byte);
		out[i] = (char)byte;
	}
	out[length] = 0;
	return length;
}

static char *text_from_hex(const char *hex) {
	char *out = malloc(strlen(hex) / 2 + 1);
	from_hex(hex, out);
	return out;
}

static int encode(int argc, char **argv) {
	static pp_message message;
	char *fields[7];
	for (int i = 0; i < 7; i++) fields[i] = text_from_hex(argv[5 + i]);
	pp_request request = {
	    .nonce = (uint8_t *)fields[0], .host_id = fields[1], .host_name = fields[2],
	    .uid = (unsigned int)strtoul(argv[2], NULL, 10), .user = fields[3], .service = fields[4], .folder = fields[5],
	    .issued_ms = strtoull(argv[3], NULL, 10), .expires_ms = strtoull(argv[4], NULL, 10),
	    .input = fields[6],
	};
	char *variables = malloc(strlen(argv[12]) / 2 + 1);
	size_t variables_size = from_hex(argv[12], variables);
	if (!pp_read_environment(variables, variables_size, &request.environment)) {
		printf("refused\n");
		return 0;
	}
	pp_begin(&message, &request);
	size_t size = 0;
	for (int i = 13; i < argc; i++) size += strlen(argv[i]) / 2 + 1;
	char *area = malloc(size + 1), *at = area;
	for (int i = 13; i < argc; i++) at += from_hex(argv[i], at) + 1;
	int ok = pp_put_arguments(&message, area, size, (size_t)(argc - 13)) && !message.failed;
	if (!ok) printf("refused");
	for (size_t i = 0; ok && i < message.length; i++) printf("%02x", message.bytes[i]);
	printf("\n");
	free(area);
	free(variables);
	for (int i = 0; i < 7; i++) free(fields[i]);
	return 0;
}

static int settings(const char *uid) {
	static char text[PP_CONFIG_MAX + 2];
	size_t size = fread(text, 1, sizeof text, stdin);
	pp_settings out;
	if (!pp_read_settings(text, size, (unsigned int)strtoul(uid, NULL, 10), &out)) {
		printf("refused\n");
		return 0;
	}
	printf("%s|%s|%s|%zu\n", out.host_id, out.host_name, out.socket_path, out.key_count);
	return 0;
}

static unsigned long long seed = 0x9e3779b97f4a7c15ull;
static unsigned int random_below(unsigned int limit) {
	seed ^= seed << 13;
	seed ^= seed >> 7;
	seed ^= seed << 17;
	return (unsigned int)((seed >> 11) % limit);
}

static int fuzz(long rounds) {
	static pp_message message;
	char key[131] = "04", good[1024];
	memset(key + 2, 'a', 128);
	int size = snprintf(good, sizeof good, "pied-pager-sudo 1\nuser 501\nhost h\nname A Mac\nsocket /s\nkey %s\nuser 502\nhost i\nname B\nsocket /t\nkey %s\n", key, key);
	long accepted = 0;
	for (long round = 0; round < rounds; round++) {
		/* Exact-size heap copies, so reading one byte too far is caught. */
		size_t length = random_below(8) ? (size_t)size : random_below((unsigned int)size);
		char *copy = malloc(length ? length : 1);
		memcpy(copy, good, length);
		for (unsigned int i = random_below(4); i > 0 && length; i--) copy[random_below((unsigned int)length)] = (char)random_below(256);
		pp_settings out;
		if (pp_read_settings(copy, length, 501, &out)) {
			accepted++;
			if (!out.key_count || out.key_count > PP_KEYS_MAX || !memchr(out.host_name, 0, sizeof out.host_name)) abort();
		}
		free(copy);

		size_t area = random_below(200);
		char *block = malloc(area ? area : 1);
		for (size_t i = 0; i < area; i++) block[i] = random_below(3) ? (char)random_below(256) : 0;
		if (area >= 4 && random_below(8)) {
			int count = (int)random_below(12);
			memcpy(block, &count, 4);
		}
		if (area > 30 && random_below(2)) memcpy(block + 4, "/s\0\0sudo\0a\0PATH=x\0", 18);
		const char *found = NULL;
		size_t found_size = 0, count = 0;
		message.length = random_below(4) ? 0 : PP_MESSAGE_MAX - random_below(40);
		message.failed = 0;
		pp_environment variables;
		if (pp_read_environment(block, area, &variables)) accepted += variables.values[PP_PATH][0] == 'x';
		if (pp_find_arguments(block, area, "/s", &found, &found_size, &count)) accepted += pp_put_arguments(&message, found, found_size, count);
		if (message.length > PP_MESSAGE_MAX) abort();
		free(block);
	}
	printf("survived %ld rounds, %s\n", rounds, accepted > rounds / 100 ? "some accepted" : "NOTHING ACCEPTED");
	return 0;
}

int main(int argc, char **argv) {
	if (argc >= 13 && strcmp(argv[1], "encode") == 0) return encode(argc, argv);
	if (argc == 3 && strcmp(argv[1], "settings") == 0) return settings(argv[2]);
	if (argc == 3 && strcmp(argv[1], "fuzz") == 0) return fuzz(atol(argv[2]));
	return 2;
}
