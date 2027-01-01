/* The signature check for tests on Linux, where Apple's Security framework doesn't exist. Never shipped. */
#include "../../sudo/verify.h"

#include <openssl/ec.h>
#include <openssl/evp.h>

int pp_verify(const uint8_t key[PP_KEY_SIZE], const uint8_t *message, size_t length, const uint8_t signature[PP_SIGNATURE_SIZE]) {
	EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
	EVP_PKEY *pkey = EVP_PKEY_new();
	EVP_MD_CTX *context = EVP_MD_CTX_new();
	ECDSA_SIG *pair = ECDSA_SIG_new();
	unsigned char *der = NULL;
	ECDSA_SIG_set0(pair, BN_bin2bn(signature, 32, NULL), BN_bin2bn(signature + 32, 32, NULL));
	int size = i2d_ECDSA_SIG(pair, &der);
	int ok = EC_KEY_oct2key(ec, key, PP_KEY_SIZE, NULL) == 1 && EVP_PKEY_set1_EC_KEY(pkey, ec) == 1 &&
	         EVP_DigestVerifyInit(context, NULL, EVP_sha256(), NULL, pkey) == 1 &&
	         EVP_DigestVerify(context, der, (size_t)size, message, length) == 1;
	OPENSSL_free(der);
	ECDSA_SIG_free(pair);
	EVP_MD_CTX_free(context);
	EVP_PKEY_free(pkey);
	EC_KEY_free(ec);
	return ok;
}
