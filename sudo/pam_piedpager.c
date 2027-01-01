/*
 * Pied Pager's sudo module: lets sudo accept an approval signed on your iPhone.
 *
 * It runs inside sudo, as root. It builds a message that says what sudo was asked to run and what could change that, sends it
 * to the Pied Pager plugin over a socket, and accepts one answer: a signature over that same message by the
 * key in /Library/PiedPager/sudo.conf, which only root can change. The plugin runs as you and only carries
 * bytes; nothing it sends can approve anything.
 *
 * Every other outcome is "ignore": sudo carries on to its usual password step, as if this module weren't here.
 */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pwd.h>
#include <stdlib.h>
#include <string.h>
#include <sys/param.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <crt_externs.h>
#include <sys/random.h>
#include <sys/sysctl.h>
#else
#include <sys/auxv.h>
#endif

#include <security/pam_appl.h>
#include <security/pam_modules.h>

#include "message.h"
#include "verify.h"

/* The tests build this file with their own folder, owner and waiting times. */
#ifndef PP_SETTINGS_FILE
#define PP_SETTINGS_FILE "/Library/PiedPager/sudo.conf"
#endif
#ifndef PP_SUDO
#define PP_SUDO "/usr/bin/sudo"
#endif
#ifndef PP_OWNER
#define PP_OWNER 0
#endif
#ifndef PP_REACH_MS
#define PP_REACH_MS 1000 /* for the plugin to say it is asking */
#endif
#ifndef PP_ANSWER_MS
#define PP_ANSWER_MS 120000 /* for you to answer */
#endif

#define PP_EXPORT __attribute__((visibility("default")))
#define START_MAX (1024 * 1024) /* the most macOS holds, and it refuses to fill a much larger buffer */

/* Sudo calls the module again for each password try. One sudo asks the phone once. */
static int asked;
static int approved;

/* Milliseconds on a clock that setting the time doesn't move. */
static int64_t ticks(void) {
	struct timespec now;
	if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return INT64_MAX;
	return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int has_terminal(void) {
	int fd = open("/dev/tty", O_RDONLY | O_NOCTTY | O_CLOEXEC);
	if (fd < 0) return 0;
	close(fd);
	return 1;
}

static int load_settings(uid_t uid, pp_settings *settings) {
	int fd = open(PP_SETTINGS_FILE, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
	if (fd < 0) return 0;
	struct stat info;
	int ok = 0;
	char *text = NULL;
	if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_uid == PP_OWNER && !(info.st_mode & (S_IWGRP | S_IWOTH)) &&
	    info.st_size > 0 && info.st_size <= PP_CONFIG_MAX && (text = malloc((size_t)info.st_size))) {
		size_t size = (size_t)info.st_size, used = 0;
		while (used < size) {
			ssize_t got = read(fd, text + used, size - used);
			if (got < 0 && errno == EINTR) continue;
			if (got <= 0) break;
			used += (size_t)got;
		}
		ok = used == size && pp_read_settings(text, size, (unsigned int)uid, settings);
	}
	free(text);
	close(fd);
	return ok;
}

#ifdef __APPLE__
/*
 * The kernel's copy pads the path before the arguments, so whoever starts sudo with an empty name could shift
 * what we read: the phone would show one command and sudo would run another. Both copies have to agree.
 */
static int matches_argv(const char *area, size_t size, size_t count) {
	char **own = *_NSGetArgv();
	if (*_NSGetArgc() < 1 || (size_t)*_NSGetArgc() != count) return 0;
	for (size_t i = 0; i < count; i++) {
		size_t length = strnlen(area, size);
		if (length == size || !own[i] || strcmp(area, own[i]) != 0) return 0;
		area += length + 1;
		size -= length + 1;
	}
	return 1;
}
#endif

/* How this process was started, as the kernel kept it. */
typedef struct {
	char *block;
	const char *arguments;
	size_t arguments_size, count;
	pp_environment environment;
} start;

#ifdef __APPLE__
/* Arguments and environment come in one block, one after the other. */
static int read_start(start *own) {
	int name[3] = {CTL_KERN, KERN_PROCARGS2, (int)getpid()};
	size_t size = START_MAX;
	if (sysctl(name, 3, own->block, &size, NULL, 0) != 0 || size >= START_MAX) return 0;
	if (!pp_find_arguments(own->block, size, PP_SUDO, &own->arguments, &own->arguments_size, &own->count)) return 0;
	if (strcmp(getprogname(), "sudo") != 0 || !matches_argv(own->arguments, own->arguments_size, own->count)) return 0;
	const char *at = own->arguments, *end = own->arguments + own->arguments_size;
	for (size_t i = 0; i < own->count; i++) at += strlen(at) + 1; /* matches_argv found every NUL */
	return pp_read_environment(at, (size_t)(end - at), &own->environment);
}
#else
static ssize_t read_proc(const char *path, char *out, size_t room) {
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return -1;
	size_t used = 0;
	ssize_t got = 0;
	while (used < room && (got = read(fd, out + used, room - used)) > 0) used += (size_t)got;
	close(fd);
	return got < 0 || used == room ? -1 : (ssize_t)used;
}
static int read_start(start *own) {
	const char *program = (const char *)getauxval(AT_EXECFN);
	ssize_t arguments = read_proc("/proc/self/cmdline", own->block, START_MAX / 2);
	ssize_t variables = read_proc("/proc/self/environ", own->block + START_MAX / 2, START_MAX / 2);
	if (!program || strcmp(program, PP_SUDO) != 0 || arguments <= 0 || variables < 0) return 0;
	own->arguments = own->block;
	own->arguments_size = (size_t)arguments;
	for (ssize_t i = 0; i < arguments; i++) own->count += own->block[i] == 0;
	return pp_read_environment(own->block + START_MAX / 2, (size_t)variables, &own->environment);
}
#endif

static const char *input_kind(void) {
	struct stat info, null;
	if (fstat(STDIN_FILENO, &info) != 0) return "null"; /* sudo opens /dev/null in its place */
	if (stat("/dev/null", &null) == 0 && S_ISCHR(info.st_mode) && info.st_rdev == null.st_rdev) return "null";
	if (isatty(STDIN_FILENO)) return "terminal";
	if (S_ISFIFO(info.st_mode)) return "pipe";
	if (S_ISREG(info.st_mode)) return "file";
	if (S_ISSOCK(info.st_mode)) return "socket";
	return "other";
}

/* Waits until `fd` is ready. Gives up at the deadline, or once whatever started sudo is gone. */
static int ready(int fd, short events, int64_t deadline, pid_t parent) {
	for (;;) {
		int64_t left = deadline - ticks();
		if (left <= 0 || getppid() != parent) return 0;
		struct pollfd wait = {.fd = fd, .events = events, .revents = 0};
		int count = poll(&wait, 1, left > 500 ? 500 : (int)left);
		if (count > 0) return 1;
		if (count < 0 && errno != EINTR) return 0;
	}
}

static int send_all(int fd, const uint8_t *bytes, size_t length, int64_t deadline, pid_t parent) {
#ifndef __APPLE__
	const int flags = MSG_NOSIGNAL;
#else
	const int flags = 0; /* SO_NOSIGPIPE is set instead; older versions of macOS have no such flag */
#endif
	while (length > 0) {
		if (!ready(fd, POLLOUT, deadline, parent)) return 0;
		ssize_t sent = send(fd, bytes, length, flags);
		if (sent < 0 && (errno == EINTR || errno == EAGAIN)) continue;
		if (sent <= 0) return 0;
		bytes += sent;
		length -= (size_t)sent;
	}
	return 1;
}

static int receive_reply(int fd, uint8_t reply[PP_REPLY_SIZE], int64_t deadline, pid_t parent) {
	size_t used = 0;
	while (used < PP_REPLY_SIZE) {
		if (!ready(fd, POLLIN, deadline, parent)) return 0;
		ssize_t got = recv(fd, reply + used, PP_REPLY_SIZE - used, 0);
		if (got < 0 && (errno == EINTR || errno == EAGAIN)) continue;
		if (got <= 0) return 0;
		used += (size_t)got;
	}
	return 1;
}

static int peer_is(int fd, uid_t uid) {
#ifdef __APPLE__
	uid_t peer = 0;
	gid_t group = 0;
	return getpeereid(fd, &peer, &group) == 0 && peer == uid;
#else
	struct ucred peer;
	socklen_t size = sizeof peer;
	return getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &size) == 0 && peer.uid == uid;
#endif
}

static int connect_plugin(const char *path, uid_t uid, int64_t deadline, pid_t parent) {
	struct sockaddr_un address;
	memset(&address, 0, sizeof address);
	address.sun_family = AF_UNIX;
	size_t length = strlen(path);
	if (length >= sizeof address.sun_path) return -1;
	memcpy(address.sun_path, path, length + 1);
	int fd = socket(AF_UNIX, SOCK_STREAM, 0);
	if (fd < 0) return -1;
	int ok = fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && fcntl(fd, F_SETFL, O_NONBLOCK) == 0;
#ifdef __APPLE__
	int on = 1;
	ok = ok && setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof on) == 0;
#endif
	if (ok && connect(fd, (struct sockaddr *)&address, sizeof address) != 0) {
		int error = 0;
		socklen_t size = sizeof error;
		ok = errno == EINPROGRESS && ready(fd, POLLOUT, deadline, parent) &&
		     getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) == 0 && error == 0;
	}
	if (ok && peer_is(fd, uid)) return fd;
	close(fd);
	return -1;
}

static void put_u32(uint8_t *at, uint32_t number) {
	at[0] = (uint8_t)(number >> 24);
	at[1] = (uint8_t)(number >> 16);
	at[2] = (uint8_t)(number >> 8);
	at[3] = (uint8_t)number;
}

/* Sends the message and waits for its signature. 1 only for one that checks out in time. */
static int ask(const pp_settings *settings, uid_t uid, const pp_message *message, int64_t started, pid_t parent) {
	int64_t reach = started + PP_REACH_MS, answer = started + PP_ANSWER_MS;
	int fd = connect_plugin(settings->socket_path, uid, reach, parent);
	if (fd < 0) return 0;
	/* Length of what follows, this process's ID, the message. */
	uint8_t head[8], reply[PP_REPLY_SIZE];
	put_u32(head, (uint32_t)(message->length + 4));
	put_u32(head + 4, (uint32_t)getpid());
	int ok = 0;
	if (send_all(fd, head, sizeof head, reach, parent) && send_all(fd, message->bytes, message->length, reach, parent) &&
	    receive_reply(fd, reply, reach, parent) && reply[0] == PP_REPLY_ASKING && receive_reply(fd, reply, answer, parent) &&
	    reply[0] == PP_REPLY_SIGNED) {
		for (size_t i = 0; i < settings->key_count && !ok; i++)
			ok = pp_verify(settings->keys[i], message->bytes, message->length, reply + 1);
		if (!ok) syslog(LOG_AUTHPRIV | LOG_WARNING, "pied-pager: refused a signature that doesn't match (uid %u)", (unsigned int)uid);
		ok = ok && ticks() < answer && getppid() == parent;
	}
	close(fd);
	return ok;
}

PP_EXPORT int pam_sm_authenticate(pam_handle_t *pam, int flags, int argc, const char **argv) {
	(void)flags;
	(void)argc;
	(void)argv;
	if (asked || geteuid() != PP_OWNER) return PAM_IGNORE;

	const void *item = NULL;
	if (pam_get_item(pam, PAM_SERVICE, &item) != PAM_SUCCESS || !item || strcmp(item, "sudo") != 0) return PAM_IGNORE;
	const char *service = item;
	if (has_terminal()) return PAM_IGNORE;

	/* Sudo can be set to check someone else's password. Only the person who ran it can approve here. */
	item = NULL;
	if (pam_get_item(pam, PAM_USER, &item) != PAM_SUCCESS || !item) return PAM_IGNORE;
	uid_t uid = getuid();
	struct passwd *account = getpwnam(item);
	if (!account || account->pw_uid != uid || uid == 0) return PAM_IGNORE;

	static pp_settings settings;
	static pp_message message;
	uint8_t nonce[PP_NONCE_SIZE];
	char folder[MAXPATHLEN];
	struct timespec now;
	if (!load_settings(uid, &settings)) return PAM_IGNORE;
	if (!getcwd(folder, sizeof folder) || folder[0] != '/' || getentropy(nonce, sizeof nonce) != 0 || clock_gettime(CLOCK_REALTIME, &now) != 0)
		return PAM_IGNORE;
	pid_t parent = getppid();
	int64_t started = ticks();
	uint64_t issued = (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
	pp_request request = {
	    .nonce = nonce,
	    .host_id = settings.host_id,
	    .host_name = settings.host_name,
	    .uid = (unsigned int)uid,
	    .user = item,
	    .service = service,
	    .folder = folder,
	    .issued_ms = issued,
	    .expires_ms = issued + PP_ANSWER_MS,
	    .input = input_kind(),
	};
	/* Too long to show whole, or not readable: that's a job for the password. */
	start own = {.block = malloc(START_MAX)};
	int whole = own.block && read_start(&own);
	if (whole) {
		request.environment = own.environment;
		pp_begin(&message, &request);
		whole = pp_put_arguments(&message, own.arguments, own.arguments_size, own.count) && !message.failed;
	}
	free(own.block);
	if (!whole) return PAM_IGNORE;

	asked = 1;
	approved = ask(&settings, uid, &message, started, parent);
	if (approved) syslog(LOG_AUTHPRIV | LOG_NOTICE, "pied-pager: approved on a paired iPhone (uid %u)", (unsigned int)uid);
	return approved ? PAM_SUCCESS : PAM_IGNORE;
}

/* Sudo asks this after a yes. Only our own yes gets one here; after a password, the other modules answer. */
PP_EXPORT int pam_sm_setcred(pam_handle_t *pam, int flags, int argc, const char **argv) {
	(void)pam;
	(void)flags;
	(void)argc;
	(void)argv;
	return approved ? PAM_SUCCESS : PAM_IGNORE;
}
