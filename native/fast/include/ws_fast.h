/*
 * ws_fast: Workspace's C/C++ speed paths, behind a plain C ABI.
 *
 * Only what benchmarks justify lives here. Every function:
 *   - takes explicit lengths and never reads past them;
 *   - allocates nothing and keeps no global state;
 *   - is fuzzed (fuzz/) and runs under ASan and UBSan in CI.
 * Callers are the safe Rust wrappers in crates/ws-fast.
 */
#ifndef WS_FAST_H
#define WS_FAST_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * FastCDC content-defined chunking (Xia et al., 2016) with normalized chunking (level 2)
 * and a 64-bit gear hash. Cut points depend only on nearby content, so inserting bytes
 * into a file changes the chunks around the insertion and no others.
 *
 * Fill it in with ws_cdc_params_init; don't set the fields by hand.
 */
typedef struct ws_cdc_params {
  uint32_t min_size;
  uint32_t avg_size;
  uint32_t max_size;
  uint64_t mask_small; /* used before avg_size: harder to match */
  uint64_t mask_large; /* used after avg_size: easier to match */
} ws_cdc_params;

/* Limits on the sizes ws_cdc_params_init accepts. */
#define WS_CDC_MIN_SIZE_FLOOR 64u
#define WS_CDC_AVG_SIZE_FLOOR 256u
#define WS_CDC_MAX_SIZE_CEIL (1u << 30)

/*
 * Checks the sizes and fills in `out`. Needs
 * 64 <= min < avg < max <= 2^30, with avg a power of two >= 256.
 * Returns 0 on success, -1 (leaving `out` untouched) otherwise.
 */
int ws_cdc_params_init(ws_cdc_params *out, uint32_t min_size, uint32_t avg_size,
                       uint32_t max_size);

/*
 * The length of the next chunk at the start of data[0..len).
 *
 * `final` says whether `data` runs to the end of the input. When it doesn't, and no cut
 * point can be decided yet (fewer than max_size bytes and no match), this returns 0: call
 * again with more bytes. When it does, the last chunk may be shorter than min_size.
 * Never returns more than len or max_size. Returns 0 for len == 0.
 */
size_t ws_cdc_cut(const ws_cdc_params *params, const uint8_t *data, size_t len, int final);

/* The gear table (256 entries), for implementations that must match this one. */
const uint64_t *ws_cdc_gear(void);

#ifdef __cplusplus
}
#endif

#endif /* WS_FAST_H */
