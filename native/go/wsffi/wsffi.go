// Package wsffi is Workspace's E2E crypto and protocol checks for Go, through the C ABI in
// crates/ws-ffi (ws.h), linked statically. Build the library first:
//
//	cargo build -p ws-ffi --release
//
// Handles are freed with Close (and, as a safety net, when the garbage collector finds them
// unreachable). Each wrapper holds a lock, so a handle closed in one goroutine can't be used
// in another, and a Keyring can't change while it's being read: the Rust side never sees a
// freed pointer from Go.
package wsffi

/*
#cgo CFLAGS: -I${SRCDIR}/../../crates/ws-ffi/include
#cgo LDFLAGS: ${SRCDIR}/../../target/release/libws_ffi.a -lm -ldl -lpthread
#include "ws.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"unsafe"
)

// Status is a WsStatus code.
type Status int32

// The library's errors, comparable with errors.Is.
var (
	ErrNull         = &Error{Status: C.WS_STATUS_NULL}
	ErrUTF8         = &Error{Status: C.WS_STATUS_UTF8}
	ErrMalformed    = &Error{Status: C.WS_STATUS_MALFORMED}
	ErrUnsupported  = &Error{Status: C.WS_STATUS_UNSUPPORTED}
	ErrDecrypt      = &Error{Status: C.WS_STATUS_DECRYPT}
	ErrBadSignature = &Error{Status: C.WS_STATUS_BAD_SIGNATURE}
	ErrWrongContext = &Error{Status: C.WS_STATUS_WRONG_CONTEXT}
	ErrNoKey        = &Error{Status: C.WS_STATUS_NO_KEY}
	ErrTooLarge     = &Error{Status: C.WS_STATUS_TOO_LARGE}
	ErrOutOfRange   = &Error{Status: C.WS_STATUS_OUT_OF_RANGE}
	// ErrClosed: the handle was closed.
	ErrClosed = errors.New("wsffi: closed")
)

// Error is a status the library returned.
type Error struct{ Status Status }

func (e *Error) Error() string {
	return "wsffi: " + C.GoString(C.ws_status_message(C.int32_t(e.Status)))
}

// Is makes errors.Is compare statuses.
func (e *Error) Is(target error) bool {
	t, ok := target.(*Error)
	return ok && t.Status == e.Status
}

func check(s C.WsStatus) error {
	if s == C.WS_STATUS_OK {
		return nil
	}
	return &Error{Status: Status(s)}
}

func init() {
	if C.ws_abi_version() != C.WS_ABI_VERSION {
		panic(fmt.Sprintf("wsffi: libws_ffi has ABI %d, ws.h says %d", C.ws_abi_version(), C.WS_ABI_VERSION))
	}
}

// Version is the library's version.
func Version() string { return C.GoString(C.ws_version()) }

// MaxIDBytes is the longest workspace, doc or scope id.
const MaxIDBytes = C.WS_MAX_ID_BYTES

func ptr(b []byte) *C.uint8_t {
	if len(b) == 0 {
		return nil
	}
	return (*C.uint8_t)(unsafe.Pointer(unsafe.SliceData(b)))
}

func str(s string) *C.uint8_t {
	if len(s) == 0 {
		return nil
	}
	return (*C.uint8_t)(unsafe.Pointer(unsafe.StringData(s)))
}

// take copies a buffer the library filled into Go memory, and frees (zeroizes) it.
func take(buf *C.WsBuffer) []byte {
	defer C.ws_buffer_free(buf)
	if buf.data == nil || buf.len == 0 {
		return nil
	}
	return C.GoBytes(unsafe.Pointer(buf.data), C.int(buf.len))
}

// handle is a C handle (P is its pointer type) behind a lock: users hold it shared, Close
// exclusively.
type handle[P comparable] struct {
	mu   sync.RWMutex
	p    P
	free func(P)
}

func (h *handle[P]) use(f func(P) error) error {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var none P
	if h.p == none {
		return ErrClosed
	}
	return f(h.p)
}

func (h *handle[P]) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	var none P
	if h.p != none {
		h.free(h.p)
		h.p = none
	}
}

// Device is a device's keys.
type Device struct{ h *handle[*C.WsDevice] }

func newDevice(p *C.WsDevice) *Device {
	d := &Device{h: &handle[*C.WsDevice]{p: p, free: func(p *C.WsDevice) { C.ws_device_free(p) }}}
	runtime.AddCleanup(d, func(h *handle[*C.WsDevice]) { h.close() }, d.h)
	return d
}

// NewDevice makes a device with fresh keys.
func NewDevice() (*Device, error) {
	var p *C.WsDevice
	if err := check(C.ws_device_generate(&p)); err != nil {
		return nil, err
	}
	return newDevice(p), nil
}

// DeviceFromSecret is a device from the secret Secret gave.
func DeviceFromSecret(secret []byte) (*Device, error) {
	var p *C.WsDevice
	if err := check(C.ws_device_from_secret(ptr(secret), C.size_t(len(secret)), &p)); err != nil {
		return nil, err
	}
	return newDevice(p), nil
}

// Secret is the device's secret, to keep (wrapped) between runs. Clear it when done.
func (d *Device) Secret() ([]byte, error) {
	var out []byte
	err := d.h.use(func(p *C.WsDevice) error {
		var buf C.WsBuffer
		err := check(C.ws_device_secret(p, &buf))
		out = take(&buf)
		return err
	})
	return out, err
}

// Public is the device's public keys: what others seal to.
func (d *Device) Public() ([64]byte, error) {
	var out [64]byte
	err := d.h.use(func(p *C.WsDevice) error {
		return check(C.ws_device_public(p, (*C.uint8_t)(unsafe.Pointer(&out[0]))))
	})
	return out, err
}

// Close frees the device, zeroizing its keys.
func (d *Device) Close() { d.h.close() }

// ScopeKey is one scope's key in one epoch.
type ScopeKey struct{ h *handle[*C.WsScopeKey] }

func newScopeKey(p *C.WsScopeKey) *ScopeKey {
	k := &ScopeKey{h: &handle[*C.WsScopeKey]{p: p, free: func(p *C.WsScopeKey) { C.ws_scope_key_free(p) }}}
	runtime.AddCleanup(k, func(h *handle[*C.WsScopeKey]) { h.close() }, k.h)
	return k
}

// NewScopeKey makes a fresh key for scope in epoch (0 for a new scope).
func NewScopeKey(scope string, epoch uint32) (*ScopeKey, error) {
	var p *C.WsScopeKey
	if err := check(C.ws_scope_key_generate(str(scope), C.size_t(len(scope)), C.uint32_t(epoch), &p)); err != nil {
		return nil, err
	}
	return newScopeKey(p), nil
}

// Rotate makes the next epoch's key (fresh, not derived from this one).
func (k *ScopeKey) Rotate() (*ScopeKey, error) {
	var next *C.WsScopeKey
	err := k.h.use(func(p *C.WsScopeKey) error { return check(C.ws_scope_key_rotate(p, &next)) })
	if err != nil {
		return nil, err
	}
	return newScopeKey(next), nil
}

// Epoch is the key's epoch.
func (k *ScopeKey) Epoch() (uint32, error) {
	var epoch C.uint32_t
	err := k.h.use(func(p *C.WsScopeKey) error { return check(C.ws_scope_key_epoch(p, &epoch)) })
	return uint32(epoch), err
}

// Close frees the key, zeroizing it.
func (k *ScopeKey) Close() { k.h.close() }

// Keyring is the scope keys a device holds.
type Keyring struct{ h *handle[*C.WsKeyring] }

// NewKeyring makes an empty keyring.
func NewKeyring() (*Keyring, error) {
	var p *C.WsKeyring
	if err := check(C.ws_keyring_new(&p)); err != nil {
		return nil, err
	}
	r := &Keyring{h: &handle[*C.WsKeyring]{p: p, free: func(p *C.WsKeyring) { C.ws_keyring_free(p) }}}
	runtime.AddCleanup(r, func(h *handle[*C.WsKeyring]) { h.close() }, r.h)
	return r, nil
}

// Insert adds a copy of key.
func (r *Keyring) Insert(key *ScopeKey) error {
	// Changing the keyring: exclusive.
	r.h.mu.Lock()
	defer r.h.mu.Unlock()
	if r.h.p == nil {
		return ErrClosed
	}
	return key.h.use(func(k *C.WsScopeKey) error { return check(C.ws_keyring_insert(r.h.p, k)) })
}

// Close frees the keyring, zeroizing its keys.
func (r *Keyring) Close() { r.h.close() }

// SealEnvelope seals key to the device with public keys recipient, signed by sender.
func SealEnvelope(sender *Device, recipient [64]byte, key *ScopeKey) ([]byte, error) {
	var out []byte
	err := sender.h.use(func(s *C.WsDevice) error {
		return key.h.use(func(k *C.WsScopeKey) error {
			var buf C.WsBuffer
			err := check(C.ws_envelope_seal(s, (*C.uint8_t)(unsafe.Pointer(&recipient[0])), k, &buf))
			out = take(&buf)
			return err
		})
	})
	return out, err
}

// OpenEnvelope opens an envelope meant for me: the scope key, and the Ed25519 key of the
// device that sealed it (check it's one you trust to hand out this scope's keys).
func OpenEnvelope(me *Device, envelope []byte) (*ScopeKey, [32]byte, error) {
	var sender [32]byte
	var key *C.WsScopeKey
	err := me.h.use(func(m *C.WsDevice) error {
		return check(C.ws_envelope_open(m, ptr(envelope), C.size_t(len(envelope)), &key, (*C.uint8_t)(unsafe.Pointer(&sender[0]))))
	})
	if err != nil {
		return nil, sender, err
	}
	return newScopeKey(key), sender, nil
}

// Header is the outside of a sealed update.
type Header struct {
	Scope  string
	Epoch  uint32
	Author [32]byte
}

func header(h *C.WsHeader) Header {
	n := min(int(h.scope_len), len(h.scope))
	out := Header{
		Scope: C.GoStringN((*C.char)(unsafe.Pointer(&h.scope[0])), C.int(n)),
		Epoch: uint32(h.epoch),
	}
	for i := range out.Author {
		out.Author[i] = byte(h.author[i])
	}
	return out
}

// SealUpdate seals a Yjs update for doc in workspace under key, signed by author.
func SealUpdate(author *Device, key *ScopeKey, workspace, doc string, update []byte) ([]byte, error) {
	var out []byte
	err := author.h.use(func(a *C.WsDevice) error {
		return key.h.use(func(k *C.WsScopeKey) error {
			var buf C.WsBuffer
			err := check(C.ws_update_seal(a, k, str(workspace), C.size_t(len(workspace)), str(doc), C.size_t(len(doc)),
				ptr(update), C.size_t(len(update)), &buf))
			out = take(&buf)
			return err
		})
	})
	runtime.KeepAlive(update)
	return out, err
}

// VerifyUpdate checks a sealed update's signature for doc in workspace, with no key (what a
// server or relay can do), and reads its outside. Still check the author may write the doc.
func VerifyUpdate(workspace, doc string, sealed []byte) (Header, error) {
	var h C.WsHeader
	err := check(C.ws_update_verify(str(workspace), C.size_t(len(workspace)), str(doc), C.size_t(len(doc)),
		ptr(sealed), C.size_t(len(sealed)), &h))
	runtime.KeepAlive(workspace)
	runtime.KeepAlive(doc)
	runtime.KeepAlive(sealed)
	if err != nil {
		return Header{}, err
	}
	return header(&h), nil
}

// OpenUpdate checks the signature and decrypts with the keyring's key for the update's scope
// and epoch.
func OpenUpdate(ring *Keyring, workspace, doc string, sealed []byte) (Header, []byte, error) {
	var h C.WsHeader
	var update []byte
	err := ring.h.use(func(r *C.WsKeyring) error {
		var buf C.WsBuffer
		err := check(C.ws_update_open(r, str(workspace), C.size_t(len(workspace)), str(doc), C.size_t(len(doc)),
			ptr(sealed), C.size_t(len(sealed)), &h, &buf))
		update = take(&buf)
		return err
	})
	if err != nil {
		return Header{}, nil, err
	}
	return header(&h), update, nil
}

// Unbundle splits a bundle into its sealed updates (or returns a single sealed update as is).
// Each item is checked to parse, not verified; the items share sealed's memory.
func Unbundle(sealed []byte) ([][]byte, error) {
	var count C.size_t
	if err := check(C.ws_bundle_count(ptr(sealed), C.size_t(len(sealed)), &count)); err != nil {
		return nil, err
	}
	if len(sealed) == 0 {
		return nil, ErrMalformed
	}
	base := uintptr(unsafe.Pointer(&sealed[0]))
	items := make([][]byte, 0, int(count))
	for i := C.size_t(0); i < count; i++ {
		var item *C.uint8_t
		var n C.size_t
		if err := check(C.ws_bundle_item(ptr(sealed), C.size_t(len(sealed)), i, &item, &n)); err != nil {
			return nil, err
		}
		// The item points into sealed: turn it back into a sub-slice rather than trusting
		// the pointer.
		start := int(uintptr(unsafe.Pointer(item)) - base)
		end := start + int(n)
		if start < 0 || end > len(sealed) || start > end {
			return nil, ErrOutOfRange
		}
		items = append(items, sealed[start:end:end])
	}
	return items, nil
}

// CheckClientMessage says whether b is one valid client → server sync message (v8).
func CheckClientMessage(b []byte) error {
	defer runtime.KeepAlive(b)
	return check(C.ws_proto_check_client(ptr(b), C.size_t(len(b))))
}

// CheckServerMessage says whether b is one valid server → client sync message.
func CheckServerMessage(b []byte) error {
	defer runtime.KeepAlive(b)
	return check(C.ws_proto_check_server(ptr(b), C.size_t(len(b))))
}
