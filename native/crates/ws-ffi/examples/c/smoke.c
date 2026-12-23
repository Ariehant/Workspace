/* ws.h from plain C11 (-Wall -Wextra -Werror -pedantic): the header compiles as C, and a
   device and a sealed update work end to end. */
#include "ws.h"

#include <stdio.h>
#include <string.h>

#define CHECK(expr)                                                     \
  do {                                                                  \
    WsStatus s_ = (expr);                                               \
    if (s_ != WS_STATUS_OK) {                                           \
      fprintf(stderr, "%s: %s\n", #expr, ws_status_message((int32_t)s_)); \
      return 1;                                                         \
    }                                                                   \
  } while (0)

int main(void) {
  const char *ws = "ws-1", *doc = "doc-1", *scope = "team", *text = "hello";
  WsDevice *me = NULL;
  WsScopeKey *key = NULL;
  WsKeyring *ring = NULL;
  WsBuffer sealed = {NULL, 0}, opened = {NULL, 0};
  WsHeader header;
  int rc = 0;

  if (ws_abi_version() != WS_ABI_VERSION) return 1;
  CHECK(ws_device_generate(&me));
  CHECK(ws_scope_key_generate((const uint8_t *)scope, strlen(scope), 0, &key));
  CHECK(ws_keyring_new(&ring));
  CHECK(ws_keyring_insert(ring, key));
  CHECK(ws_update_seal(me, key, (const uint8_t *)ws, strlen(ws), (const uint8_t *)doc,
                       strlen(doc), (const uint8_t *)text, strlen(text), &sealed));
  CHECK(ws_update_open(ring, (const uint8_t *)ws, strlen(ws), (const uint8_t *)doc, strlen(doc),
                       sealed.data, sealed.len, &header, &opened));
  if (opened.len != strlen(text) || memcmp(opened.data, text, opened.len) != 0) rc = 1;
  if (header.epoch != 0 || header.scope_len != strlen(scope)) rc = 1;

  ws_buffer_free(&sealed);
  ws_buffer_free(&opened);
  ws_keyring_free(ring);
  ws_scope_key_free(key);
  ws_device_free(me);
  puts(rc == 0 ? "ok" : "FAIL");
  return rc;
}
