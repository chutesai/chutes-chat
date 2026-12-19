/*
 * ML-KEM-768 for the chat's end-to-end encrypted inference (chat/src/lib/e2e/mlkem.ts), compiled to WebAssembly.
 *
 * One compilation unit with the vendored mlkem-native (third_party/mlkem-native, the C backend only): the ML-KEM
 * functions stay internal, and only the functions below are exported. The module has no imports: there is no libc,
 * no allocator and no random source. Randomness comes from the page (crypto.getRandomValues), written into `coins`
 * before keypair or encaps, so only the deterministic API of FIPS 203 (keypair_derand, enc_derand, dec) is built. The
 * known-answer tests call the same functions with the vectors' seeds.
 *
 * Buffers are fixed, in the module's memory: the page writes the inputs at the addresses these functions return,
 * calls the operation and reads the outputs, then calls mlkem_wipe. The module is used by one caller at a time.
 *
 * SPDX-License-Identifier: MIT
 */

#include <stddef.h>
#include <stdint.h>

/* No libc: byte loops for copy and set, and a zeroize the optimiser cannot drop. */
#define MLK_CONFIG_CUSTOM_MEMCPY
static inline void *mlk_memcpy(void *dest, const void *src, size_t n)
{
    unsigned char *d = (unsigned char *)dest;
    const unsigned char *s = (const unsigned char *)src;
    while (n--) {
        *d++ = *s++;
    }
    return dest;
}
#define MLK_CONFIG_CUSTOM_MEMSET
static inline void *mlk_memset(void *dest, int c, size_t n)
{
    unsigned char *d = (unsigned char *)dest;
    while (n--) {
        *d++ = (unsigned char)c;
    }
    return dest;
}
#define MLK_CONFIG_CUSTOM_ZEROIZE
static inline void mlk_zeroize(void *ptr, size_t len)
{
    volatile unsigned char *p = (volatile unsigned char *)ptr;
    while (len--) {
        *p++ = 0;
    }
}

#define MLK_CONFIG_PARAMETER_SET 768
#define MLK_CONFIG_NAMESPACE_PREFIX chat_mlkem768
#define MLK_CONFIG_NO_RANDOMIZED_API
#define MLK_CONFIG_INTERNAL_API_QUALIFIER static
#define MLK_CONFIG_EXTERNAL_API_QUALIFIER static
#include "third_party/mlkem-native/mlkem_native.c"
#include "third_party/mlkem-native/mlkem_native.h"

#if MLKEM768_PUBLICKEYBYTES != 1184 || MLKEM768_SECRETKEYBYTES != 2400 || MLKEM768_CIPHERTEXTBYTES != 1088 || \
    MLKEM768_BYTES != 32
#error "ML-KEM-768 sizes"
#endif

#define EXPORT(name) __attribute__((export_name(#name), visibility("default")))

static uint8_t buf_pk[MLKEM768_PUBLICKEYBYTES];
static uint8_t buf_sk[MLKEM768_SECRETKEYBYTES];
static uint8_t buf_ct[MLKEM768_CIPHERTEXTBYTES];
static uint8_t buf_ss[MLKEM768_BYTES];
static uint8_t buf_coins[64];

EXPORT(mlkem_pk) uint8_t *mlkem_pk(void) { return buf_pk; }
EXPORT(mlkem_sk) uint8_t *mlkem_sk(void) { return buf_sk; }
EXPORT(mlkem_ct) uint8_t *mlkem_ct(void) { return buf_ct; }
EXPORT(mlkem_ss) uint8_t *mlkem_ss(void) { return buf_ss; }
EXPORT(mlkem_coins) uint8_t *mlkem_coins(void) { return buf_coins; }

/* pk, sk from coins[0:64] (d || z). 0 on success. */
EXPORT(mlkem_keypair) int mlkem_keypair(void)
{
    return chat_mlkem768_keypair_derand(buf_pk, buf_sk, buf_coins);
}

/* ct, ss from pk and coins[0:32] (m). Nonzero when pk fails FIPS 203's modulus check. */
EXPORT(mlkem_enc) int mlkem_enc(void)
{
    return chat_mlkem768_enc_derand(buf_ct, buf_ss, buf_pk, buf_coins);
}

/* ss from ct and sk (implicit rejection: a changed ct gives an unrelated ss). Nonzero when sk fails its hash check. */
EXPORT(mlkem_dec) int mlkem_dec(void)
{
    return chat_mlkem768_dec(buf_ss, buf_ct, buf_sk);
}

/* Zero every buffer (the secret key, the shared secret and the coins). */
EXPORT(mlkem_wipe) void mlkem_wipe(void)
{
    mlk_zeroize(buf_pk, sizeof buf_pk);
    mlk_zeroize(buf_sk, sizeof buf_sk);
    mlk_zeroize(buf_ct, sizeof buf_ct);
    mlk_zeroize(buf_ss, sizeof buf_ss);
    mlk_zeroize(buf_coins, sizeof buf_coins);
}
