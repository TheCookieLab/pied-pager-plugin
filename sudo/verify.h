#ifndef PIED_PAGER_VERIFY_H
#define PIED_PAGER_VERIFY_H

#include "message.h"

/* 1 when `signature` (r then s) is `key`'s ECDSA P-256 signature over the SHA-256 of `message`, otherwise 0. */
int pp_verify(const uint8_t key[PP_KEY_SIZE], const uint8_t *message, size_t length, const uint8_t signature[PP_SIGNATURE_SIZE]);

#endif
