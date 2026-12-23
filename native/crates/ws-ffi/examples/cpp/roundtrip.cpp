// ws.h from C++: two devices, a scope key sealed from one to the other, an update sealed,
// verified without a key, opened, and refused when moved or changed. RAII owns every handle
// and buffer. Built under ASan + UBSan in CI (see the README).
#include "ws.h"

#include <cstdio>
#include <cstdlib>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace {

int failures = 0;

void check(bool ok, const char *what) {
  if (!ok) {
    std::fprintf(stderr, "FAIL: %s\n", what);
    ++failures;
  }
}

void expect(WsStatus got, WsStatus want, const char *what) {
  if (got != want) {
    std::fprintf(stderr, "FAIL: %s: got %s, want %s\n", what, ws_status_message(got),
                 ws_status_message(want));
    ++failures;
  }
}

struct DeviceFree { void operator()(WsDevice *d) const { ws_device_free(d); } };
struct ScopeKeyFree { void operator()(WsScopeKey *k) const { ws_scope_key_free(k); } };
struct KeyringFree { void operator()(WsKeyring *r) const { ws_keyring_free(r); } };
using Device = std::unique_ptr<WsDevice, DeviceFree>;
using ScopeKey = std::unique_ptr<WsScopeKey, ScopeKeyFree>;
using Keyring = std::unique_ptr<WsKeyring, KeyringFree>;

// A WsBuffer that frees (and so zeroizes) itself.
struct Buffer {
  WsBuffer raw{nullptr, 0};
  Buffer() = default;
  Buffer(const Buffer &) = delete;
  Buffer &operator=(const Buffer &) = delete;
  ~Buffer() { ws_buffer_free(&raw); }
  std::vector<uint8_t> bytes() const { return {raw.data, raw.data + raw.len}; }
};

const uint8_t *bytes_of(std::string_view s) { return reinterpret_cast<const uint8_t *>(s.data()); }

Device new_device() {
  WsDevice *d = nullptr;
  expect(ws_device_generate(&d), WS_STATUS_OK, "generate device");
  return Device(d);
}

std::vector<uint8_t> public_keys(const Device &d) {
  std::vector<uint8_t> out(WS_DEVICE_PUBLIC_BYTES);
  expect(ws_device_public(d.get(), out.data()), WS_STATUS_OK, "public keys");
  return out;
}

constexpr std::string_view kWorkspace = "ws-1";
constexpr std::string_view kDoc = "doc-1";

WsStatus open_update(const Keyring &ring, std::string_view doc, std::span<const uint8_t> sealed,
                     std::vector<uint8_t> &update) {
  WsHeader header{};
  Buffer out;
  WsStatus s = ws_update_open(ring.get(), bytes_of(kWorkspace), kWorkspace.size(), bytes_of(doc),
                              doc.size(), sealed.data(), sealed.size(), &header, &out.raw);
  update = out.bytes();
  return s;
}

}  // namespace

int main() {
  check(ws_abi_version() == WS_ABI_VERSION, "the library matches the header");
  std::printf("ws %s (ABI %u)\n", ws_version(), ws_abi_version());

  Device alice = new_device();
  Device bob = new_device();
  ScopeKey key;
  {
    WsScopeKey *k = nullptr;
    constexpr std::string_view scope = "team";
    expect(ws_scope_key_generate(bytes_of(scope), scope.size(), 0, &k), WS_STATUS_OK, "scope key");
    key.reset(k);
  }

  // Alice seals the key to Bob.
  Buffer envelope;
  auto bob_public = public_keys(bob);
  expect(ws_envelope_seal(alice.get(), bob_public.data(), key.get(), &envelope.raw), WS_STATUS_OK,
         "seal envelope");
  Keyring ring;
  {
    WsKeyring *r = nullptr;
    expect(ws_keyring_new(&r), WS_STATUS_OK, "keyring");
    ring.reset(r);
    WsScopeKey *opened = nullptr;
    uint8_t sender[32];
    expect(ws_envelope_open(bob.get(), envelope.raw.data, envelope.raw.len, &opened, sender),
           WS_STATUS_OK, "open envelope");
    ScopeKey bobs(opened);
    auto alice_public = public_keys(alice);
    check(std::equal(sender, sender + 32, alice_public.begin()), "the envelope names Alice");
    expect(ws_keyring_insert(ring.get(), bobs.get()), WS_STATUS_OK, "insert key");
  }

  // Alice writes an update; anyone can check it; Bob reads it.
  constexpr std::string_view text = "a Yjs update";
  Buffer sealed;
  expect(ws_update_seal(alice.get(), key.get(), bytes_of(kWorkspace), kWorkspace.size(),
                        bytes_of(kDoc), kDoc.size(), bytes_of(text), text.size(), &sealed.raw),
         WS_STATUS_OK, "seal update");
  auto sealed_bytes = sealed.bytes();
  WsHeader header{};
  expect(ws_update_verify(bytes_of(kWorkspace), kWorkspace.size(), bytes_of(kDoc), kDoc.size(),
                          sealed_bytes.data(), sealed_bytes.size(), &header),
         WS_STATUS_OK, "verify without a key");
  check(std::string_view(reinterpret_cast<const char *>(header.scope), header.scope_len) == "team",
        "header scope");
  std::vector<uint8_t> update;
  expect(open_update(ring, kDoc, sealed_bytes, update), WS_STATUS_OK, "open update");
  check(std::string_view(reinterpret_cast<const char *>(update.data()), update.size()) == text,
        "same update back");

  // Moved to another doc, or one byte changed: refused, and nothing comes out.
  expect(open_update(ring, "doc-2", sealed_bytes, update), WS_STATUS_BAD_SIGNATURE, "moved");
  check(update.empty(), "no output when refused");
  for (size_t i = 0; i < sealed_bytes.size(); i += 7) {
    auto tampered = sealed_bytes;
    tampered[i] ^= 0x01;
    WsStatus s = open_update(ring, kDoc, tampered, update);
    check(s != WS_STATUS_OK, "a changed byte is refused");
  }

  // Misuse the library can see.
  expect(ws_device_generate(nullptr), WS_STATUS_NULL, "NULL out");
  expect(ws_update_verify(nullptr, 4, bytes_of(kDoc), kDoc.size(), sealed_bytes.data(),
                          sealed_bytes.size(), nullptr),
         WS_STATUS_NULL, "NULL with a length");
  const uint8_t not_utf8[] = {0xff, 0xfe};
  expect(ws_update_verify(not_utf8, 2, bytes_of(kDoc), kDoc.size(), sealed_bytes.data(),
                          sealed_bytes.size(), nullptr),
         WS_STATUS_UTF8, "not UTF-8");
  std::string unknown = ws_status_message(12345);
  check(unknown == "unknown status", "unknown status codes are safe");

  if (failures != 0) {
    std::fprintf(stderr, "%d failure(s)\n", failures);
    return EXIT_FAILURE;
  }
  std::puts("ok");
  return EXIT_SUCCESS;
}
