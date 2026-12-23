// libFuzzer target: any sizes and any bytes. Chunks must tile the input, stay within the
// limits, and come out the same whether the input is given whole or in pieces.
#include "ws_fast.h"

#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <cstring>

extern "C" int LLVMFuzzerTestOneInput(const std::uint8_t *data, std::size_t size) {
  if (size < 8) {
    return 0;
  }
  std::uint32_t a = 0;
  std::uint32_t b = 0;
  std::memcpy(&a, data, 4);
  std::memcpy(&b, data + 4, 4);
  data += 8;
  size -= 8;
  const std::uint32_t avg = 256U << (a % 8U);
  const std::uint32_t min = 64U + (a >> 8U) % (avg - 64U);
  const std::uint32_t max = avg + 1U + b % (avg * 8U);
  ws_cdc_params p{};
  if (ws_cdc_params_init(&p, min, avg, max) != 0) {
    std::abort();  // these sizes are always valid
  }
  std::size_t at = 0;
  while (at < size) {
    const std::size_t rest = size - at;
    const std::size_t n = ws_cdc_cut(&p, data + at, rest, 1);
    if (n == 0 || n > rest || n > p.max_size || (n < p.min_size && n != rest)) {
      std::abort();
    }
    // Given only part of what follows, the cut is the same or not yet decided.
    const std::size_t partial = rest / 2;
    const std::size_t m = ws_cdc_cut(&p, data + at, partial, 0);
    if (m != 0 && m != n) {
      std::abort();
    }
    at += n;
  }
  return 0;
}
