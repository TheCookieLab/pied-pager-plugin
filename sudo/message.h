/*
 * The parts of Pied Pager's sudo module that only handle bytes: the message the iPhone signs, the settings
 * file, and the replies from the plugin. No PAM, no sockets, no crypto, so the tests can feed them anything.
 */
#ifndef PIED_PAGER_MESSAGE_H
#define PIED_PAGER_MESSAGE_H

#include <stddef.h>
#include <stdint.h>

#define PP_MESSAGE_TAG "PP1-sudo\n"
#define PP_MESSAGE_MAX 16384
#define PP_NONCE_SIZE 32
#define PP_KEY_SIZE 65
#define PP_SIGNATURE_SIZE 64
#define PP_KEYS_MAX 4
#define PP_CONFIG_MAX 65536
#define PP_ARGUMENTS_MAX 4096

/* A message being written. Once something doesn't fit, `failed` stays set and nothing more is added. */
typedef struct {
	uint8_t bytes[PP_MESSAGE_MAX];
	size_t length;
	int failed;
} pp_message;

/* What the root-owned settings file says about one user. */
typedef struct {
	char host_id[129];
	char host_name[256];
	char socket_path[104]; /* macOS's limit for a socket address, with its NUL */
	uint8_t keys[PP_KEYS_MAX][PP_KEY_SIZE];
	size_t key_count;
} pp_settings;

/*
 * What sudo takes from the caller's environment that can change what runs as root: where it looks for the
 * command and what root's scripts inherit (PATH), what `sudo -s` starts (SHELL), and what macOS's own rules
 * let through (HOME, EDITOR, VISUAL). The phone has to see these as well as the arguments.
 */
enum { PP_PATH, PP_SHELL, PP_HOME, PP_EDITOR, PP_VISUAL, PP_SUDO_EDITOR, PP_VARIABLES };
typedef struct {
	const char *values[PP_VARIABLES]; /* NULL when it isn't set */
} pp_environment;

typedef struct {
	const uint8_t *nonce;
	const char *host_id;
	const char *host_name;
	unsigned int uid;
	const char *user;
	const char *service;
	const char *folder;
	uint64_t issued_ms;
	uint64_t expires_ms;
	const char *input; /* what the command would read: null, terminal, pipe, file, socket or other */
	pp_environment environment;
} pp_request;

void pp_put(pp_message *message, const void *bytes, size_t length);
void pp_put_text(pp_message *message, const char *text);
void pp_put_number(pp_message *message, uint64_t number);

/* Writes everything but the arguments. */
void pp_begin(pp_message *message, const pp_request *request);

/* Adds the argument count and `count` NUL-terminated arguments from `area`. Returns 1, or 0
 * if `area` is short or the first argument isn't sudo. */
int pp_put_arguments(pp_message *message, const char *area, size_t size, size_t count);

/*
 * Finds the arguments in what macOS returns for KERN_PROCARGS2, whose first string must be `program`: sudo under
 * another name can behave differently (sudoedit). Returns 1, or 0 if anything isn't as expected.
 */
int pp_find_arguments(const char *block, size_t size, const char *program, const char **area, size_t *area_size, size_t *count);

/* Reads the variables above from NUL-terminated NAME=value strings. Returns 1, or 0 if one is there twice (sudo and
 * the command could each pick a different one), the last string is cut, or there's no PATH. The values point into `area`. */
int pp_read_environment(const char *area, size_t size, pp_environment *out);

/* Reads `uid`'s settings from the file's text. Returns 1, or 0 if there are none or anything in the file is off. */
int pp_read_settings(const char *text, size_t length, unsigned int uid, pp_settings *out);

/* Every reply from the plugin is one record: a status byte, then 64 bytes that only "signed" uses. */
#define PP_REPLY_SIZE (1 + PP_SIGNATURE_SIZE)
enum { PP_REPLY_NO = 0, PP_REPLY_SIGNED = 1, PP_REPLY_ASKING = 2 };

#endif
