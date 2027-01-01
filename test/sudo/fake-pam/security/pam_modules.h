#include <security/pam_appl.h>
int pam_sm_authenticate(pam_handle_t *pam, int flags, int argc, const char **argv);
int pam_sm_setcred(pam_handle_t *pam, int flags, int argc, const char **argv);
