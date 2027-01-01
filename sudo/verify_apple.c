#include "verify.h"

#include <Security/Security.h>

int pp_verify(const uint8_t key[PP_KEY_SIZE], const uint8_t *message, size_t length, const uint8_t signature[PP_SIGNATURE_SIZE]) {
	const void *names[] = {kSecAttrKeyType, kSecAttrKeyClass};
	const void *values[] = {kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClassPublic};
	CFDictionaryRef kind = CFDictionaryCreate(NULL, names, values, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFDataRef key_data = CFDataCreate(NULL, key, PP_KEY_SIZE);
	CFDataRef message_data = CFDataCreate(NULL, message, (CFIndex)length);
	CFDataRef signature_data = CFDataCreate(NULL, signature, PP_SIGNATURE_SIZE);
	SecKeyRef public_key = kind && key_data ? SecKeyCreateWithData(key_data, kind, NULL) : NULL;
	int ok = public_key && message_data && signature_data &&
	         SecKeyVerifySignature(public_key, kSecKeyAlgorithmECDSASignatureMessageRFC4754SHA256, message_data, signature_data, NULL);
	if (public_key) CFRelease(public_key);
	if (signature_data) CFRelease(signature_data);
	if (message_data) CFRelease(message_data);
	if (key_data) CFRelease(key_data);
	if (kind) CFRelease(kind);
	return ok ? 1 : 0;
}
