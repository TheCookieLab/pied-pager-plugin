/*
 * Runs the real module the way sudo does, without sudo: built as a program named `sudo`, started with the
 * arguments under test. Prints one line: what each of three password tries, then setcred, came back with.
 * PP_SUDO is wherever the tests put it. FAKE_SERVICE and FAKE_USER change what PAM would say.
 */
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <unistd.h>

#include <security/pam_appl.h>

/* Containers run the tests as root, whom the module always leaves alone. Pretend to be user 501 there. */
static uid_t test_uid(void) { return getuid() ? getuid() : 501; }
static uid_t test_euid(void) { return geteuid(); }

static struct passwd *test_getpwnam(const char *name) {
	static struct passwd account;
	account.pw_uid = atoi(name) > 0 ? (uid_t)atoi(name) : test_uid();
	return &account;
}

#ifdef __APPLE__
static int test_getpeereid(int fd, uid_t *uid, gid_t *gid) {
	int result = getpeereid(fd, uid, gid);
	if (*uid == 0) *uid = 501;
	return result;
}
#define getpeereid test_getpeereid
#else
static int test_getsockopt(int fd, int level, int name, void *value, socklen_t *size) {
	int result = getsockopt(fd, level, name, value, size);
	if (name == SO_PEERCRED && ((struct ucred *)value)->uid == 0) ((struct ucred *)value)->uid = 501;
	return result;
}
#define getsockopt test_getsockopt
#endif
#define getuid test_uid
#define geteuid test_euid
#define getpwnam test_getpwnam
#define PP_OWNER geteuid()

#include "../../sudo/pam_piedpager.c"

/* Without a PATH the sanitizer can't find its symbolizer and says so on stderr, which the tests read. */
const char *__asan_default_options(void);
const char *__asan_default_options(void) { return "symbolize=0"; }

int pam_get_item(const pam_handle_t *pam, int type, const void **item) {
	(void)pam;
	const char *service = getenv("FAKE_SERVICE"), *user = getenv("FAKE_USER");
	*item = type == PAM_SERVICE ? (service ? service : "sudo") : (user ? user : "tester");
	return PAM_SUCCESS;
}

static const char *word(int result) { return result == PAM_SUCCESS ? "yes" : result == PAM_IGNORE ? "ignore" : "OTHER"; }

int main(void) {
	for (int i = 0; i < 3; i++) printf("%s ", word(pam_sm_authenticate(NULL, 0, 0, NULL)));
	printf("%s\n", word(pam_sm_setcred(NULL, 0, 0, NULL)));
	return 0;
}
