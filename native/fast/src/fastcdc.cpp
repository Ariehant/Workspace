// FastCDC content-defined chunking. See include/ws_fast.h for the contract.
#include "ws_fast.h"

#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <span>

namespace {

// splitmix64: fills the gear table from a fixed seed at compile time, so the table is the
// same everywhere and anyone can recompute it (crates/ws-fast does, to check this one).
constexpr std::uint64_t splitmix64(std::uint64_t &state) {
  state += 0x9E3779B97F4A7C15ULL;
  std::uint64_t z = state;
  z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
  z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
  return z ^ (z >> 31);
}

constexpr std::array<std::uint64_t, 256> make_gear() {
  std::array<std::uint64_t, 256> gear{};
  std::uint64_t state = 0x5753434443310000ULL;  // "WSCDC1"
  for (auto &g : gear) {
    g = splitmix64(state);
  }
  return gear;
}

constexpr std::array<std::uint64_t, 256> kGear = make_gear();

// A mask of `bits` one-bits at the top of the word. With h = (h << 1) + gear[byte], the
// top bits depend on the last 64 bytes, so they make a 64-byte rolling window.
constexpr std::uint64_t top_bits(unsigned bits) {
  if (bits == 0) {
    return 0;
  }
  if (bits >= 64) {
    return ~std::uint64_t{0};
  }
  return ~std::uint64_t{0} << (64U - bits);
}

constexpr unsigned kNormalization = 2;

// Hashes data[from, to), returning the index just past the first position whose hash has
// all `mask` bits clear, or 0 when there is none.
std::size_t scan(std::span<const std::uint8_t> data, std::size_t from, std::size_t to,
                 std::uint64_t mask, std::uint64_t &hash) {
  for (std::size_t i = from; i < to; ++i) {
    // Unsigned, so the shift and add wrap by definition. The index is a byte: always < 256.
    hash = (hash << 1U) + kGear[data[i]];  // NOLINT(cppcoreguidelines-pro-bounds-constant-array-index)
    if ((hash & mask) == 0) {
      return i + 1;
    }
  }
  return 0;
}

}  // namespace

extern "C" int ws_cdc_params_init(ws_cdc_params *out, std::uint32_t min_size,
                                  std::uint32_t avg_size, std::uint32_t max_size) {
  if (out == nullptr || min_size < WS_CDC_MIN_SIZE_FLOOR || avg_size < WS_CDC_AVG_SIZE_FLOOR ||
      !std::has_single_bit(avg_size) || min_size >= avg_size || avg_size >= max_size ||
      max_size > WS_CDC_MAX_SIZE_CEIL) {
    return -1;
  }
  const auto bits = static_cast<unsigned>(std::countr_zero(avg_size));
  out->min_size = min_size;
  out->avg_size = avg_size;
  out->max_size = max_size;
  out->mask_small = top_bits(bits + kNormalization);
  out->mask_large = top_bits(bits - kNormalization);
  return 0;
}

extern "C" std::size_t ws_cdc_cut(const ws_cdc_params *params, const std::uint8_t *data,
                                  std::size_t len, int final) {
  if (params == nullptr || data == nullptr || len == 0) {
    return 0;
  }
  const std::span<const std::uint8_t> bytes(data, len);
  const std::size_t min = params->min_size;
  const std::size_t max = params->max_size;
  if (len <= min) {
    return final != 0 ? len : 0;
  }
  const std::size_t end = len < max ? len : max;
  const std::size_t normal = end < params->avg_size ? end : params->avg_size;
  std::uint64_t hash = 0;
  if (const std::size_t cut = scan(bytes, min, normal, params->mask_small, hash); cut != 0) {
    return cut;
  }
  if (const std::size_t cut = scan(bytes, normal, end, params->mask_large, hash); cut != 0) {
    return cut;
  }
  // No content cut: a forced one at max_size, or the end of the input.
  if (end == max || final != 0) {
    return end;
  }
  return 0;
}

extern "C" const std::uint64_t *ws_cdc_gear(void) { return kGear.data(); }
