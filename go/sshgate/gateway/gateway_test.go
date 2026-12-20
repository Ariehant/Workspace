package gateway

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// fakeAuth is the server's side, in memory.
type fakeAuth struct {
	mu      sync.Mutex
	keys    map[string]*Key // by fingerprint
	invites map[[32]byte]*Invite
	touched int
}

func newFakeAuth() *fakeAuth {
	return &fakeAuth{keys: map[string]*Key{}, invites: map[[32]byte]*Invite{}}
}

func (f *fakeAuth) KeyByFingerprint(_ context.Context, fp string) (*Key, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if k, ok := f.keys[fp]; ok {
		c := *k
		return &c, nil
	}
	return nil, nil
}

func (f *fakeAuth) KeyByID(_ context.Context, id string) (*Key, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, k := range f.keys {
		if k.ID == id {
			c := *k
			return &c, nil
		}
	}
	return nil, nil
}

func (f *fakeAuth) Invite(_ context.Context, hash [32]byte) (*Invite, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if i, ok := f.invites[hash]; ok {
		c := *i
		return &c, nil
	}
	return nil, nil
}

func (f *fakeAuth) Touch(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.touched++
	return nil
}

func (f *fakeAuth) addKey(t *testing.T, id, user string, pub ssh.PublicKey, allowed bool) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keys[Fingerprint(pub)] = &Key{
		ID: id, UserID: user, PublicKey: string(ssh.MarshalAuthorizedKey(pub)), Allowed: allowed,
	}
}

func (f *fakeAuth) setAllowed(id string, allowed bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, k := range f.keys {
		if k.ID == id {
			k.Allowed = allowed
		}
	}
}

func (f *fakeAuth) addInvite(id, token string, status InviteStatus) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.invites[sha256.Sum256([]byte(token))] = &Invite{ID: id, Status: status}
}

func newSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	return signer
}

// httpUpstream is the server's HTTP port.
func httpUpstream(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "hello from workspace")
	}), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l.Addr().String()
}

// echoUpstream echoes lines back, and keeps connections open until told otherwise.
func echoUpstream(t *testing.T) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				_, _ = io.Copy(c, c)
			}()
		}
	}()
	t.Cleanup(func() { _ = l.Close() })
	return l.Addr().String()
}

type testGateway struct {
	*Gateway
	addr    string
	hostKey ssh.PublicKey
	auth    *fakeAuth
}

func startGateway(t *testing.T, cfg Config) *testGateway {
	t.Helper()
	auth := newFakeAuth()
	if cfg.HostKey == nil {
		cfg.HostKey = newSigner(t)
	}
	if cfg.Upstream == "" {
		cfg.Upstream = httpUpstream(t)
	}
	cfg.Auth = auth
	g, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = g.Serve(l) }()
	t.Cleanup(func() { _ = g.Close() })
	return &testGateway{Gateway: g, addr: l.Addr().String(), hostKey: cfg.HostKey.PublicKey(), auth: auth}
}

func (tg *testGateway) dial(user string, method ssh.AuthMethod) (*ssh.Client, error) {
	return ssh.Dial("tcp", tg.addr, &ssh.ClientConfig{
		User:            user,
		Auth:            []ssh.AuthMethod{method},
		HostKeyCallback: ssh.FixedHostKey(tg.hostKey),
		Timeout:         5 * time.Second,
	})
}

func get(t *testing.T, client *ssh.Client) (string, error) {
	t.Helper()
	hc := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			return client.Dial("tcp", Destination+":80")
		},
	}}
	res, err := hc.Get("http://workspace/")
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return string(body), err
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// closed reports whether an SSH client's connection ends within a few seconds.
func closed(client *ssh.Client) bool {
	done := make(chan struct{})
	go func() {
		_ = client.Wait()
		close(done)
	}()
	select {
	case <-done:
		return true
	case <-time.After(5 * time.Second):
		return false
	}
}

func TestOnlyForwardsToTheWorkspace(t *testing.T) {
	tg := startGateway(t, Config{})
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	client, err := tg.dial("anyone", ssh.PublicKeys(key))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	body, err := get(t, client)
	if err != nil || body != "hello from workspace" {
		t.Fatalf("forward to the workspace: %q %v", body, err)
	}
	waitFor(t, "touch", func() bool {
		tg.auth.mu.Lock()
		defer tg.auth.mu.Unlock()
		return tg.auth.touched == 1
	})
	if n := tg.Connections(); n != 1 {
		t.Fatalf("connections = %d", n)
	}

	if _, err := client.NewSession(); err == nil {
		t.Fatal("a shell/exec session was opened")
	}
	upstream := tg.cfg.Upstream
	for _, dest := range []string{upstream, "localhost:80", "127.0.0.1:22", "example.com:443"} {
		if c, err := client.Dial("tcp", dest); err == nil {
			c.Close()
			t.Fatalf("forward to %s was allowed", dest)
		}
	}
	if c, err := client.Dial("unix", "/run/docker.sock"); err == nil {
		c.Close()
		t.Fatal("a Unix socket forward was allowed")
	}
	if l, err := client.Listen("tcp", "127.0.0.1:0"); err == nil {
		l.Close()
		t.Fatal("a reverse forward was allowed")
	}
	// Still usable after all that.
	if body, err := get(t, client); err != nil || body != "hello from workspace" {
		t.Fatalf("after refusals: %q %v", body, err)
	}
}

func TestHostKeyIsMadeOncePrivateAndPinned(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "keys", "ssh_host_ed25519")
	first, err := LoadOrCreateHostKey(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("host key mode %#o", info.Mode().Perm())
	}
	if dirInfo, _ := os.Stat(filepath.Dir(path)); dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("host key folder mode %#o", dirInfo.Mode().Perm())
	}
	again, err := LoadOrCreateHostKey(path)
	if err != nil {
		t.Fatal(err)
	}
	if Fingerprint(first.PublicKey()) != Fingerprint(again.PublicKey()) {
		t.Fatal("the host key changed on restart")
	}
	if !strings.HasPrefix(Fingerprint(first.PublicKey()), "SHA256:") {
		t.Fatal("fingerprint form")
	}

	// Readable by others: refused.
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadOrCreateHostKey(path); err == nil {
		t.Fatal("a world-readable host key was used")
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}

	// A teammate pinning another key refuses to talk to it.
	tg := startGateway(t, Config{HostKey: first})
	if tg.Fingerprint() != Fingerprint(first.PublicKey()) {
		t.Fatal("gateway fingerprint")
	}
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	_, err = ssh.Dial("tcp", tg.addr, &ssh.ClientConfig{
		User: "x", Auth: []ssh.AuthMethod{ssh.PublicKeys(key)},
		HostKeyCallback: ssh.FixedHostKey(newSigner(t).PublicKey()), Timeout: 5 * time.Second,
	})
	if err == nil {
		t.Fatal("connected to a gateway with another host key")
	}
	client, err := tg.dial("x", ssh.PublicKeys(key))
	if err != nil {
		t.Fatal(err)
	}
	client.Close()

	// Only ed25519 host keys.
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaSigner, _ := ssh.NewSignerFromKey(rsaKey)
	if _, err := New(Config{HostKey: rsaSigner, Auth: newFakeAuth(), Upstream: "127.0.0.1:1"}); err == nil {
		t.Fatal("an RSA host key was taken")
	}
	// The upstream must be loopback.
	for _, up := range []string{"10.0.0.1:80", "example.com:80", "127.0.0.1", "127.0.0.1:0"} {
		if _, err := New(Config{HostKey: first, Auth: newFakeAuth(), Upstream: up}); err == nil {
			t.Fatalf("upstream %q was taken", up)
		}
	}
}

func TestOnlyRegisteredAllowedKeys(t *testing.T) {
	tg := startGateway(t, Config{})

	stranger := newSigner(t)
	if _, err := tg.dial("x", ssh.PublicKeys(stranger)); err == nil {
		t.Fatal("an unregistered key got in")
	}

	disabled := newSigner(t)
	tg.auth.addKey(t, "k2", "u2", disabled.PublicKey(), false)
	if _, err := tg.dial("x", ssh.PublicKeys(disabled)); err == nil {
		t.Fatal("a disabled person got in")
	}

	weak, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	weakSigner, _ := ssh.NewSignerFromKey(weak)
	tg.auth.addKey(t, "k3", "u3", weakSigner.PublicKey(), true)
	if _, err := tg.dial("x", ssh.PublicKeys(weakSigner)); err == nil {
		t.Fatal("an RSA-1024 key got in")
	}

	strong, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	strongSigner, _ := ssh.NewSignerFromKey(strong)
	tg.auth.addKey(t, "k4", "u4", strongSigner.PublicKey(), true)
	client, err := tg.dial("x", ssh.PublicKeys(strongSigner))
	if err != nil {
		t.Fatalf("an RSA-2048 key: %v", err)
	}
	client.Close()

	// A key registered under another key's fingerprint (a confused server) isn't taken.
	other := newSigner(t)
	tg.auth.mu.Lock()
	tg.auth.keys[Fingerprint(other.PublicKey())] = &Key{
		ID: "k5", UserID: "u5", PublicKey: string(ssh.MarshalAuthorizedKey(newSigner(t).PublicKey())), Allowed: true,
	}
	tg.auth.mu.Unlock()
	if _, err := tg.dial("x", ssh.PublicKeys(other)); err == nil {
		t.Fatal("a key whose stored form differs got in")
	}
}

func TestReadPublicKey(t *testing.T) {
	key := newSigner(t).PublicKey()
	line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
	got, fp, err := ReadPublicKey("  " + line + " me@laptop\n")
	if err != nil || got != line || fp != Fingerprint(key) {
		t.Fatalf("ReadPublicKey: %q %q %v", got, fp, err)
	}
	weak, _ := rsa.GenerateKey(rand.Reader, 1024)
	weakSigner, _ := ssh.NewSignerFromKey(weak)
	for _, bad := range []string{
		"",
		"not a key",
		string(ssh.MarshalAuthorizedKey(weakSigner.PublicKey())),
		`command="/bin/sh" ` + line,
		line + "\n" + line,
	} {
		if _, _, err := ReadPublicKey(bad); err == nil {
			t.Fatalf("ReadPublicKey took %q", bad)
		}
	}
}

func TestInviteWorksOnceAndOneAtATime(t *testing.T) {
	tg := startGateway(t, Config{Recheck: 50 * time.Millisecond})
	tg.auth.addInvite("i1", "tok-joining", InviteValid)

	if _, err := tg.dial(InviteUser, ssh.Password("wrong")); err == nil {
		t.Fatal("a wrong token got in")
	}
	if _, err := tg.dial("root", ssh.Password("tok-joining")); err == nil {
		t.Fatal("the token worked with another user name")
	}

	first, err := tg.dial(InviteUser, ssh.Password("tok-joining"))
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if body, err := get(t, first); err != nil || body != "hello from workspace" {
		t.Fatalf("invite forward: %q %v", body, err)
	}
	if _, err := tg.dial(InviteUser, ssh.Password("tok-joining")); err == nil {
		t.Fatal("a second connection with the same invite got in")
	}

	// The teammate joins (the invite is accepted): this connection stays…
	tg.auth.addInvite("i1", "tok-joining", InviteAccepted)
	time.Sleep(200 * time.Millisecond)
	if body, err := get(t, first); err != nil || body != "hello from workspace" {
		t.Fatalf("after joining: %q %v", body, err)
	}
	// …but the invite doesn't let anyone in again, even once this connection is gone.
	first.Close()
	waitFor(t, "the connection to go", func() bool { return tg.Connections() == 0 })
	if _, err := tg.dial(InviteUser, ssh.Password("tok-joining")); err == nil {
		t.Fatal("an accepted invite got in again")
	}
	tg.auth.addInvite("i2", "tok-late", InviteExpired)
	if _, err := tg.dial(InviteUser, ssh.Password("tok-late")); err == nil {
		t.Fatal("an expired invite got in")
	}
	if _, err := tg.dial(InviteUser, ssh.Password(strings.Repeat("x", MaxInviteToken+1))); err == nil {
		t.Fatal("an over-long token was tried")
	}
}

func TestInviteConnectionsEnd(t *testing.T) {
	tg := startGateway(t, Config{InviteSession: 300 * time.Millisecond})
	tg.auth.addInvite("i1", "tok-a", InviteValid)
	client, err := tg.dial(InviteUser, ssh.Password("tok-a"))
	if err != nil {
		t.Fatal(err)
	}
	if !closed(client) {
		t.Fatal("an invite connection outlived its time")
	}
	// Its slot is free again while the invite is still pending.
	client, err = tg.dial(InviteUser, ssh.Password("tok-a"))
	if err != nil {
		t.Fatal(err)
	}
	// Revoking the invite ends it at once.
	tg.Revoke(Event{Kind: EventInvite, ID: "i1"})
	if !closed(client) {
		t.Fatal("a revoked invite's connection stayed")
	}
}

// openTunnel signs in with key and opens a forward to the echo upstream.
func openTunnel(t *testing.T, tg *testGateway, key ssh.Signer) (*ssh.Client, net.Conn) {
	t.Helper()
	client, err := tg.dial("x", ssh.PublicKeys(key))
	if err != nil {
		t.Fatal(err)
	}
	conn, err := client.Dial("tcp", Destination+":80")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Write([]byte("ping\n")); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || line != "ping\n" {
		t.Fatalf("echo: %q %v", line, err)
	}
	return client, conn
}

func tunnelCut(conn net.Conn) bool {
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, err := conn.Read(make([]byte, 1))
	var timeout net.Error
	return err != nil && !(errors.As(err, &timeout) && timeout.Timeout())
}

func TestRevocationClosesTheTunnel(t *testing.T) {
	tg := startGateway(t, Config{Upstream: echoUpstream(t), Recheck: 100 * time.Millisecond})
	cases := []struct {
		name   string
		revoke func(keyID, userID string)
	}{
		{"key deleted", func(k, _ string) { tg.Revoke(Event{Kind: EventKey, ID: k}) }},
		{"person removed", func(_, u string) { tg.Revoke(Event{Kind: EventUser, ID: u}) }},
		{"found on the minute check", func(k, _ string) { tg.auth.setAllowed(k, false) }},
	}
	for i, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			key := newSigner(t)
			keyID, userID := fmt.Sprintf("k%d", i), fmt.Sprintf("u%d", i)
			tg.auth.addKey(t, keyID, userID, key.PublicKey(), true)
			client, conn := openTunnel(t, tg, key)
			// Someone else's connection isn't touched.
			bystander := newSigner(t)
			tg.auth.addKey(t, "b"+keyID, "b"+userID, bystander.PublicKey(), true)
			otherClient, otherConn := openTunnel(t, tg, bystander)
			defer otherClient.Close()

			c.revoke(keyID, userID)
			if !tunnelCut(conn) {
				t.Fatal("the forward stayed open")
			}
			if !closed(client) {
				t.Fatal("the connection stayed open")
			}
			if _, err := otherConn.Write([]byte("still\n")); err != nil {
				t.Fatal(err)
			}
			if line, err := bufio.NewReader(otherConn).ReadString('\n'); err != nil || line != "still\n" {
				t.Fatalf("bystander: %q %v", line, err)
			}
		})
	}
}

func TestRevokedWhileSigningIn(t *testing.T) {
	tg := startGateway(t, Config{})
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	// The event arrives before the connection is set up (the server was quicker).
	tg.Revoke(Event{Kind: EventKey, ID: "k1"})
	client, err := tg.dial("x", ssh.PublicKeys(key))
	if err == nil {
		if !closed(client) {
			t.Fatal("a connection signed in with a just-revoked key")
		}
	}
}

func TestFailedSignInsMakeTheAddressWait(t *testing.T) {
	tg := startGateway(t, Config{})
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	for i := 0; i < MaxFailures; i++ {
		if _, err := tg.dial(InviteUser, ssh.Password(fmt.Sprintf("guess-%d", i))); err == nil {
			t.Fatal("a guess got in")
		}
	}
	if _, err := tg.dial("x", ssh.PublicKeys(key)); err == nil {
		t.Fatal("the address didn't have to wait")
	}
	// Other addresses aren't affected.
	if tg.blocked("192.0.2.1") {
		t.Fatal("another address waits")
	}
}

func TestUnsignedConnectionsAreBounded(t *testing.T) {
	tg := startGateway(t, Config{AuthTimeout: 300 * time.Millisecond})
	var conns []net.Conn
	for i := 0; i < MaxPending; i++ {
		c, err := net.Dial("tcp", tg.addr)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
		// The gateway's version line shows it took the connection.
		if _, err := bufio.NewReader(c).ReadString('\n'); err != nil {
			t.Fatalf("connection %d: %v", i, err)
		}
	}
	extra, err := net.Dial("tcp", tg.addr)
	if err != nil {
		t.Fatal(err)
	}
	_ = extra.SetReadDeadline(time.Now().Add(2 * time.Second))
	if n, err := extra.Read(make([]byte, 64)); err == nil {
		t.Fatalf("an extra unsigned connection was served (%d bytes)", n)
	}
	// Each is closed when its time to sign in runs out.
	for _, c := range conns {
		_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, err := io.Copy(io.Discard, c); err != nil {
			t.Fatalf("not closed: %v", err)
		}
	}
	// And the address may connect again.
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	waitFor(t, "pending connections to clear", func() bool {
		tg.mu.Lock()
		defer tg.mu.Unlock()
		return tg.pending["127.0.0.1"] == 0
	})
	client, err := tg.dial("x", ssh.PublicKeys(key))
	if err != nil {
		t.Fatal(err)
	}
	client.Close()
}

func TestCloseEndsEverything(t *testing.T) {
	tg := startGateway(t, Config{Upstream: echoUpstream(t)})
	key := newSigner(t)
	tg.auth.addKey(t, "k1", "u1", key.PublicKey(), true)
	client, conn := openTunnel(t, tg, key)
	if err := tg.Close(); err != nil {
		t.Fatal(err)
	}
	if !tunnelCut(conn) || !closed(client) {
		t.Fatal("Close left a connection open")
	}
	if _, err := net.DialTimeout("tcp", tg.addr, time.Second); err == nil {
		t.Fatal("still listening")
	}
}
