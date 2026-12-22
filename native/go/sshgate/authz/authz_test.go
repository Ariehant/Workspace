package authz

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"workspace/sshgate/gateway"
)

// memBackend is the server's data, in memory.
type memBackend struct {
	mu      sync.Mutex
	keys    map[string]gateway.Key
	invites map[[32]byte]gateway.Invite
	touched []string
	subs    map[chan gateway.Event]struct{}
}

func newBackend() *memBackend {
	return &memBackend{
		keys:    map[string]gateway.Key{},
		invites: map[[32]byte]gateway.Invite{},
		subs:    map[chan gateway.Event]struct{}{},
	}
}

func (b *memBackend) KeyByFingerprint(_ context.Context, fp string) (*gateway.Key, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if k, ok := b.keys[fp]; ok {
		return &k, nil
	}
	return nil, nil
}

func (b *memBackend) KeyByID(_ context.Context, id string) (*gateway.Key, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, k := range b.keys {
		if k.ID == id {
			return &k, nil
		}
	}
	return nil, nil
}

func (b *memBackend) Invite(_ context.Context, hash [32]byte) (*gateway.Invite, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if i, ok := b.invites[hash]; ok {
		return &i, nil
	}
	return nil, nil
}

func (b *memBackend) Touch(_ context.Context, id string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.touched = append(b.touched, id)
	return nil
}

func (b *memBackend) Subscribe() (<-chan gateway.Event, func()) {
	ch := make(chan gateway.Event, 16)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		delete(b.subs, ch)
		b.mu.Unlock()
	}
}

func (b *memBackend) subscribers() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

func (b *memBackend) revoke(ev gateway.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		ch <- ev
	}
}

func newSecret(t *testing.T) []byte {
	t.Helper()
	s := make([]byte, SecretBytes)
	if _, err := rand.Read(s); err != nil {
		t.Fatal(err)
	}
	return s
}

func socketPath(t *testing.T) string {
	t.Helper()
	// Unix socket paths are short (108 bytes); t.TempDir can be longer.
	dir, err := os.MkdirTemp("", "sg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, "auth.sock")
}

// serve runs h on a Unix socket; stop takes it down.
func serve(t *testing.T, path string, h http.Handler) (stop func()) {
	t.Helper()
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(l) }()
	var once sync.Once
	stop = func() { once.Do(func() { _ = srv.Close() }) }
	t.Cleanup(stop)
	return stop
}

func TestLookups(t *testing.T) {
	secret, backend, path := newSecret(t), newBackend(), socketPath(t)
	backend.keys["SHA256:abc"] = gateway.Key{ID: "k1", UserID: "u1", PublicKey: "ssh-ed25519 AAAA", Allowed: true}
	hash := sha256.Sum256([]byte("tok"))
	backend.invites[hash] = gateway.Invite{ID: "i1", Status: gateway.InviteValid}
	serve(t, path, NewHandler(secret, backend))
	client, err := New(path, secret)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	key, err := client.KeyByFingerprint(ctx, "SHA256:abc")
	if err != nil || key == nil || key.ID != "k1" || key.UserID != "u1" || !key.Allowed {
		t.Fatalf("by fingerprint: %+v %v", key, err)
	}
	if key, err := client.KeyByFingerprint(ctx, "SHA256:nope"); err != nil || key != nil {
		t.Fatalf("unknown fingerprint: %+v %v", key, err)
	}
	if key, err := client.KeyByID(ctx, "k1"); err != nil || key == nil || key.ID != "k1" {
		t.Fatalf("by id: %+v %v", key, err)
	}
	invite, err := client.Invite(ctx, hash)
	if err != nil || invite == nil || invite.ID != "i1" || invite.Status != gateway.InviteValid {
		t.Fatalf("invite: %+v %v", invite, err)
	}
	if invite, err := client.Invite(ctx, sha256.Sum256([]byte("other"))); err != nil || invite != nil {
		t.Fatalf("unknown invite: %+v %v", invite, err)
	}
	if err := client.Touch(ctx, "k1"); err != nil {
		t.Fatal(err)
	}
	if len(backend.touched) != 1 || backend.touched[0] != "k1" {
		t.Fatalf("touched %v", backend.touched)
	}
}

func TestWithoutTheSecretNothingWorks(t *testing.T) {
	secret, backend, path := newSecret(t), newBackend(), socketPath(t)
	backend.keys["SHA256:abc"] = gateway.Key{ID: "k1", UserID: "u1", Allowed: true}
	serve(t, path, NewHandler(secret, backend))

	// A process that reaches the socket but lacks the secret is refused.
	stranger, _ := New(path, newSecret(t))
	if key, err := stranger.KeyByFingerprint(context.Background(), "SHA256:abc"); err == nil {
		t.Fatalf("a stranger got an answer: %+v", key)
	}
	res, err := (&http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}}).Post("http://x/v1/keys/by-fingerprint", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unsigned request: %d", res.StatusCode)
	}
}

// An impostor at the socket path (it got there first) says yes to everything; the gateway
// doesn't believe it.
func TestAnImpostorServerIsNotBelieved(t *testing.T) {
	secret, path := newSecret(t), socketPath(t)
	impostor := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(headerMac, "00")
		if r.URL.Path == "/v1/events" {
			line, _ := json.Marshal(eventLine{Seq: 1, Kind: "ping", Mac: "00"})
			_, _ = w.Write(append(line, '\n'))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"key":    gateway.Key{ID: "k1", UserID: "u1", PublicKey: "x", Allowed: true},
			"invite": gateway.Invite{ID: "i1", Status: gateway.InviteValid},
		})
	})
	serve(t, path, impostor)
	client, _ := New(path, secret)
	ctx := context.Background()
	if _, err := client.KeyByFingerprint(ctx, "SHA256:abc"); !errors.Is(err, ErrBadAnswer) {
		t.Fatalf("key from an impostor: %v", err)
	}
	if _, err := client.Invite(ctx, [32]byte{}); !errors.Is(err, ErrBadAnswer) {
		t.Fatalf("invite from an impostor: %v", err)
	}
	connected, err := client.follow(ctx, func(gateway.Event) { t.Error("an impostor's event was taken") }, nil)
	if connected || !errors.Is(err, ErrBadAnswer) {
		t.Fatalf("impostor events: %v %v", connected, err)
	}
}

func TestReplaysAndOldRequestsAreRefused(t *testing.T) {
	secret, backend := newSecret(t), newBackend()
	h := NewHandler(secret, backend)
	client, _ := New("/nonexistent", secret)
	body := []byte(`{"id":"k1"}`)
	req, _, err := client.request(context.Background(), http.MethodPost, "/v1/keys/by-id", body)
	if err != nil {
		t.Fatal(err)
	}
	send := func(r *http.Request) int {
		clone := r.Clone(context.Background())
		clone.Body = io.NopCloser(bytesReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, clone)
		return rec.Code
	}
	if code := send(req); code != http.StatusOK {
		t.Fatalf("first: %d", code)
	}
	if code := send(req); code != http.StatusUnauthorized {
		t.Fatalf("replayed: %d", code)
	}

	// Signed for another path: refused.
	moved, _, _ := client.request(context.Background(), http.MethodPost, "/v1/keys/by-id", body)
	moved.URL.Path = "/v1/keys/touch"
	if code := send(moved); code != http.StatusUnauthorized {
		t.Fatalf("moved: %d", code)
	}

	// Too old: refused, even with a fresh nonce and a valid MAC.
	old, _, _ := client.request(context.Background(), http.MethodPost, "/v1/keys/by-id", body)
	ts := strconv.FormatInt(time.Now().Add(-2*MaxSkew).Unix(), 10)
	nonce := old.Header.Get(headerNonce)
	old.Header.Set(headerTime, ts)
	old.Header.Set(headerMac, hexMac(secret, labelRequest, ts, nonce, http.MethodPost, "/v1/keys/by-id", string(body)))
	if code := send(old); code != http.StatusUnauthorized {
		t.Fatalf("old: %d", code)
	}
}

func TestEventsReachTheGatewayAndReconnect(t *testing.T) {
	secret, backend, path := newSecret(t), newBackend(), socketPath(t)
	stop := serve(t, path, NewHandler(secret, backend))
	client, _ := New(path, secret)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan gateway.Event, 8)
	connects := make(chan struct{}, 8)
	go client.Events(ctx, func(ev gateway.Event) { events <- ev }, func() { connects <- struct{}{} })

	wait := func(what string, ch <-chan struct{}) {
		t.Helper()
		select {
		case <-ch:
		case <-time.After(10 * time.Second):
			t.Fatalf("timed out waiting for %s", what)
		}
	}
	wait("connect", connects)
	backend.revoke(gateway.Event{Kind: gateway.EventKey, ID: "k1"})
	backend.revoke(gateway.Event{Kind: gateway.EventUser, ID: "u1"})
	for _, want := range []gateway.Event{{Kind: gateway.EventKey, ID: "k1"}, {Kind: gateway.EventUser, ID: "u1"}} {
		select {
		case got := <-events:
			if got != want {
				t.Fatalf("event %+v, want %+v", got, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("event not delivered")
		}
	}

	// The server restarts: the gateway reconnects (and is told to check everything again).
	stop()
	_ = os.Remove(path)
	serve(t, path, NewHandler(secret, backend))
	wait("reconnect", connects)
	deadline := time.Now().Add(5 * time.Second)
	for backend.subscribers() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	backend.revoke(gateway.Event{Kind: gateway.EventInvite, ID: "i9"})
	select {
	case got := <-events:
		if got.Kind != gateway.EventInvite || got.ID != "i9" {
			t.Fatalf("after reconnect: %+v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("event after reconnect not delivered")
	}
}

// The whole road: the gateway asks the server through the socket, and a revocation from the
// server closes the connection.
func TestGatewayThroughTheSocket(t *testing.T) {
	secret, backend, path := newSecret(t), newBackend(), socketPath(t)
	serve(t, path, NewHandler(secret, backend))
	client, _ := New(path, secret)

	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	go func() {
		for {
			c, err := upstream.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()

	_, hostPrivate, _ := ed25519.GenerateKey(rand.Reader)
	hostKey, _ := ssh.NewSignerFromKey(hostPrivate)
	g, err := gateway.New(gateway.Config{HostKey: hostKey, Upstream: upstream.Addr().String(), Auth: client})
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go client.Events(ctx, g.Revoke, g.CheckAll)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = g.Serve(l) }()

	_, userPrivate, _ := ed25519.GenerateKey(rand.Reader)
	userKey, _ := ssh.NewSignerFromKey(userPrivate)
	backend.mu.Lock()
	backend.keys[gateway.Fingerprint(userKey.PublicKey())] = gateway.Key{
		ID: "k1", UserID: "u1", PublicKey: string(ssh.MarshalAuthorizedKey(userKey.PublicKey())), Allowed: true,
	}
	backend.mu.Unlock()

	conn, err := ssh.Dial("tcp", l.Addr().String(), &ssh.ClientConfig{
		User: "me", Auth: []ssh.AuthMethod{ssh.PublicKeys(userKey)},
		HostKeyCallback: ssh.FixedHostKey(hostKey.PublicKey()), Timeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	tunnel, err := conn.Dial("tcp", gateway.Destination+":80")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tunnel.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 2)
	if _, err := io.ReadFull(tunnel, buf); err != nil || string(buf) != "hi" {
		t.Fatalf("echo: %q %v", buf, err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for backend.subscribers() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	backend.revoke(gateway.Event{Kind: gateway.EventUser, ID: "u1"})
	done := make(chan error, 1)
	go func() { done <- conn.Wait() }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the revoked connection stayed open")
	}
}
