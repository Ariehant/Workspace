// Unit tests for the FastCDC chunker (no framework: each check aborts with a message).
#include "ws_fast.h"

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>

namespace {

int failures = 0;

void check(bool ok, const char *what, int line) {
  if (!ok) {
    std::fprintf(stderr, "FAIL line %d: %s\n", line, what);
    ++failures;
  }
}
#define CHECK(x) check((x), #x, __LINE__)

std::vector<std::uint8_t> noise(std::size_t n, std::uint64_t seed) {
  std::vector<std::uint8_t> out(n);
  for (auto &b : out) {
    seed ^= seed << 13U;
    seed ^= seed >> 7U;
    seed ^= seed << 17U;
    b = static_cast<std::uint8_t>(seed);
  }
  return out;
}

std::vector<std::size_t> chunk_all(const ws_cdc_params &p, const std::vector<std::uint8_t> &d) {
  std::vector<std::size_t> sizes;
  std::size_t at = 0;
  while (at < d.size()) {
    const std::size_t n = ws_cdc_cut(&p, d.data() + at, d.size() - at, 1);
    if (n == 0) {
      break;
    }
    sizes.push_back(n);
    at += n;
  }
  return sizes;
}

void params_are_checked() {
  ws_cdc_params p{};
  CHECK(ws_cdc_params_init(&p, 2048, 8192, 65536) == 0);
  CHECK(ws_cdc_params_init(&p, 2048, 8000, 65536) == -1);    // avg not a power of two
  CHECK(ws_cdc_params_init(&p, 8192, 8192, 65536) == -1);    // min == avg
  CHECK(ws_cdc_params_init(&p, 2048, 65536, 65536) == -1);   // avg == max
  CHECK(ws_cdc_params_init(&p, 32, 8192, 65536) == -1);      // min too small
  CHECK(ws_cdc_params_init(&p, 64, 128, 65536) == -1);       // avg too small
  CHECK(ws_cdc_params_init(&p, 2048, 8192, (1U << 30) + 1) == -1);
  CHECK(ws_cdc_params_init(nullptr, 2048, 8192, 65536) == -1);
}

void sizes_stay_in_bounds() {
  ws_cdc_params p{};
  CHECK(ws_cdc_params_init(&p, 2048, 8192, 65536) == 0);
  const auto data = noise(4U << 20U, 1);
  const auto sizes = chunk_all(p, data);
  std::size_t total = 0;
  for (std::size_t i = 0; i < sizes.size(); ++i) {
    total += sizes[i];
    CHECK(sizes[i] <= p.max_size);
    if (i + 1 < sizes.size()) {
      CHECK(sizes[i] >= p.min_size);
    }
  }
  CHECK(total == data.size());
  const double avg = static_cast<double>(total) / static_cast<double>(sizes.size());
  std::printf("4 MiB of noise: %zu chunks, average %.0f bytes\n", sizes.size(), avg);
  CHECK(avg > 4096 && avg < 16384);  // normalized chunking keeps it near 8 KiB
}

void an_insert_moves_only_nearby_cuts() {
  ws_cdc_params p{};
  CHECK(ws_cdc_params_init(&p, 2048, 8192, 65536) == 0);
  auto data = noise(2U << 20U, 7);
  const auto before = chunk_all(p, data);
  data.insert(data.begin() + 100000, {1, 2, 3, 4, 5});  // at kAt
  const auto after = chunk_all(p, data);
  // A chunk end is unchanged if it's at the same place: the same offset before the insert,
  // or 5 bytes later after it.
  constexpr std::size_t kAt = 100000;
  std::vector<std::size_t> ends_before;
  ends_before.reserve(before.size());
  std::size_t at = 0;
  for (auto s : before) ends_before.push_back(at += s);
  std::size_t shared = 0;
  at = 0;
  for (auto s : after) {
    at += s;
    const std::size_t was = at <= kAt ? at : at - 5;
    for (auto e : ends_before) {
      if (e == was) {
        ++shared;
        break;
      }
    }
  }
  std::printf("insert of 5 bytes: %zu of %zu chunks unchanged\n", shared, after.size());
  CHECK(shared + 3 >= after.size());
}

void streaming_matches_whole() {
  ws_cdc_params p{};
  CHECK(ws_cdc_params_init(&p, 256, 1024, 4096) == 0);
  const auto data = noise(200000, 3);
  const auto whole = chunk_all(p, data);
  // Feed it in pieces of 777 bytes, asking for more whenever the cut isn't decided.
  std::vector<std::size_t> streamed;
  std::size_t start = 0;
  std::size_t have = 0;
  while (start < data.size()) {
    const bool final = have == data.size();
    const std::size_t n = ws_cdc_cut(&p, data.data() + start, have - start, final ? 1 : 0);
    if (n == 0) {
      CHECK(!final || have == start);
      have = have + 777 < data.size() ? have + 777 : data.size();
      continue;
    }
    streamed.push_back(n);
    start += n;
  }
  CHECK(streamed == whole);
}

void edges() {
  ws_cdc_params p{};
  CHECK(ws_cdc_params_init(&p, 256, 1024, 4096) == 0);
  const std::uint8_t byte = 9;
  CHECK(ws_cdc_cut(&p, &byte, 0, 1) == 0);
  CHECK(ws_cdc_cut(&p, &byte, 1, 1) == 1);
  CHECK(ws_cdc_cut(&p, &byte, 1, 0) == 0);
  CHECK(ws_cdc_cut(nullptr, &byte, 1, 1) == 0);
  CHECK(ws_cdc_cut(&p, nullptr, 1, 1) == 0);
  const std::vector<std::uint8_t> zeros(100000, 0);
  for (auto s : chunk_all(p, zeros)) CHECK(s <= 4096);
  CHECK(ws_cdc_gear()[0] != ws_cdc_gear()[1]);
}

}  // namespace

int main() {
  params_are_checked();
  sizes_stay_in_bounds();
  an_insert_moves_only_nearby_cuts();
  streaming_matches_whole();
  edges();
  if (failures != 0) {
    std::fprintf(stderr, "%d check(s) failed\n", failures);
    return EXIT_FAILURE;
  }
  std::puts("all FastCDC checks passed");
  return EXIT_SUCCESS;
}
