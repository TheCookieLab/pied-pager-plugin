/* Just enough of PAM for the tests to call the module without PAM's headers. The values don't matter here. */
#ifndef FAKE_PAM_APPL_H
#define FAKE_PAM_APPL_H
typedef struct pam_handle pam_handle_t;
enum { PAM_SUCCESS = 0, PAM_SYSTEM_ERR = 4, PAM_IGNORE = 25 };
enum { PAM_SERVICE = 1, PAM_USER = 2 };
int pam_get_item(const pam_handle_t *pam, int type, const void **item);
#endif
