package relay_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"workspace/sshgate/gateway"
	"workspace/sshgate/join"
	"workspace/sshgate/relay"
)

// sshd is a real OpenSSH sshd on 127.0.0.1, as this user, with its own host key and
// authorized_keys: the VPS, as main's relay tests use it (apps/server/src/ssh/test-sshd.ts).
type sshd struct {
	dir, config, authorized string
	port                    int
	user                    string
	fingerprint             string
	cmd                     *exec.Cmd
	log                     *syncBuffer
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func newSigner(t *testing.T) (ssh.Signer, ed25519.PrivateKey) {
	t.Helper()
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	return signer, private
}

func startSshd(t *testing.T) *sshd {
	t.Helper()
	path := ""
	for _, p := range []string{"/usr/sbin/sshd", "/usr/local/sbin/sshd"} {
		if _, err := os.Stat(p); err == nil {
			path = p
			break
		}
	}
	if path == "" {
		if os.Getenv("SSHGATE_REQUIRE_SSHD") != "" {
			t.Fatal("sshd isn't installed")
		}
		t.Skip("sshd isn't installed")
	}
	dir, err := os.MkdirTemp("", "sshd")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	host, private := newSigner(t)
	block, err := ssh.MarshalPrivateKey(private, "")
	if err != nil {
		t.Fatal(err)
	}
	hostKey := filepath.Join(dir, "host_ed25519")
	if err := os.WriteFile(hostKey, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	me, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	s := &sshd{
		dir: dir, authorized: filepath.Join(dir, "authorized_keys"), config: filepath.Join(dir, "sshd_config"),
		port: freePort(t), user: me.Username, fingerprint: ssh.FingerprintSHA256(host.PublicKey()),
	}
	if err := os.WriteFile(s.authorized, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	config := strings.Join([]string{
		fmt.Sprintf("Port %d", s.port),
		"ListenAddress 127.0.0.1",
		"HostKey " + hostKey,
		"PidFile " + filepath.Join(dir, "sshd.pid"),
		"AuthorizedKeysFile " + s.authorized,
		"PasswordAuthentication no",
		"KbdInteractiveAuthentication no",
		"UsePAM no",
		"StrictModes no",
		"PermitRootLogin prohibit-password",
		"AllowTcpForwarding yes",
		"LogLevel VERBOSE",
	}, "\n") + "\n"
	if err := os.WriteFile(s.config, []byte(config), 0o600); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() == 0 {
		_ = os.MkdirAll("/run/sshd", 0o755)
	}
	if out, err := exec.Command(path, "-t", "-f", s.config).CombinedOutput(); err != nil {
		t.Fatalf("sshd -t: %v %s", err, out)
	}
	s.start(t, path)
	t.Cleanup(s.stop)
	return s
}

func (s *sshd) start(t *testing.T, path string) {
	t.Helper()
	s.log = &syncBuffer{}
	s.cmd = exec.Command(path, "-D", "-e", "-f", s.config)
	s.cmd.Stderr = s.log
	// Its own process group, so stopping it also stops the children serving connections
	// (which keep the log pipe open otherwise).
	s.cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	s.cmd.WaitDelay = 5 * time.Second
	if err := s.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 200; i++ {
		c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", s.port), time.Second)
		if err == nil {
			c.Close()
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("sshd didn't start: %s", s.log.String())
}

func (s *sshd) stop() {
	if s.cmd != nil && s.cmd.Process != nil && s.cmd.ProcessState == nil {
		// As a VPS going down would: the connections' children too.
		for _, pid := range descendants(s.cmd.Process.Pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		_ = syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL)
		_ = s.cmd.Wait()
	}
}

// descendants are the processes below pid (sshd's per-connection children are in sessions of
// their own, so a process group kill misses them, and they rename themselves).
func descendants(pid int) []int {
	parents := map[int][]int{}
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		child, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile(filepath.Join("/proc", e.Name(), "stat"))
		if err != nil {
			continue
		}
		// pid (comm) state ppid …; comm may hold spaces, so read after the last ')'.
		fields := strings.Fields(string(stat[bytes.LastIndexByte(stat, ')')+1:]))
		if len(fields) < 2 {
			continue
		}
		if ppid, err := strconv.Atoi(fields[1]); err == nil {
			parents[ppid] = append(parents[ppid], child)
		}
	}
	var out []int
	queue := []int{pid}
	for len(queue) > 0 {
		next := queue[0]
		queue = queue[1:]
		for _, c := range parents[next] {
			out = append(out, c)
			queue = append(queue, c)
		}
	}
	return out
}

func (s *sshd) authorize(t *testing.T, lines ...string) {
	t.Helper()
	if err := os.WriteFile(s.authorized, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func authorizedLine(options string, key ssh.PublicKey) string {
	return options + " " + strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
}

// staticAuth knows one key.
type staticAuth struct{ key gateway.Key }

func (a staticAuth) KeyByFingerprint(_ context.Context, fp string) (*gateway.Key, error) {
	parsed, _, _, _, err := ssh.ParseAuthorizedKey([]byte(a.key.PublicKey))
	if err != nil || ssh.FingerprintSHA256(parsed) != fp {
		return nil, nil
	}
	k := a.key
	return &k, nil
}

func (a staticAuth) KeyByID(_ context.Context, id string) (*gateway.Key, error) {
	if id != a.key.ID {
		return nil, nil
	}
	k := a.key
	return &k, nil
}

func (staticAuth) Invite(context.Context, [32]byte) (*gateway.Invite, error) { return nil, nil }
func (staticAuth) Touch(context.Context, string) error                       { return nil }

type setup struct {
	vps        *sshd
	remotePort int
	serverKey  ssh.Signer
	joinKey    ssh.Signer
	userKey    ssh.Signer
	gateway    *gateway.Gateway
}

func newSetup(t *testing.T) *setup {
	t.Helper()
	vps := startSshd(t)
	s := &setup{vps: vps, remotePort: freePort(t)}
	s.serverKey, _ = newSigner(t)
	s.joinKey, _ = newSigner(t)
	s.userKey, _ = newSigner(t)
	r := fmt.Sprintf("127.0.0.1:%d", s.remotePort)
	vps.authorize(t,
		authorizedLine(fmt.Sprintf(`restrict,port-forwarding,permitlisten="%s",permitopen="%s",command="/bin/false"`, r, r), s.serverKey.PublicKey()),
		authorizedLine(fmt.Sprintf(`restrict,port-forwarding,permitlisten="127.0.0.1:1",permitopen="%s",command="/bin/false"`, r), s.joinKey.PublicKey()),
	)

	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "hello through the relay")
	}), ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(upstream) }()
	t.Cleanup(func() { _ = srv.Close() })

	host, _ := newSigner(t)
	g, err := gateway.New(gateway.Config{
		HostKey:  host,
		Upstream: upstream.Addr().String(),
		Auth: staticAuth{gateway.Key{
			ID: "k1", UserID: "u1", PublicKey: string(ssh.MarshalAuthorizedKey(s.userKey.PublicKey())), Allowed: true,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = g.Close() })
	s.gateway = g
	return s
}

func (s *setup) relayConfig(fingerprint string) relay.Config {
	return relay.Config{
		Host: "127.0.0.1", Port: s.vps.port, User: s.vps.user,
		Key: s.serverKey, Fingerprint: fingerprint, RemotePort: s.remotePort,
		OnConn:     func(c net.Conn) { s.gateway.ServeConn(c, gateway.RelayAddress) },
		MinBackoff: 50 * time.Millisecond, MaxBackoff: 200 * time.Millisecond,
	}
}

func runRelay(t *testing.T, cfg relay.Config) *relay.Relay {
	t.Helper()
	r, err := relay.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		r.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return r
}

func waitState(t *testing.T, r *relay.Relay, want relay.Status, log func() string) relay.State {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		st := r.State()
		if st.Status == want {
			return st
		}
		if time.Now().After(deadline) {
			t.Fatalf("relay is %+v, want %s; sshd log:\n%s", st, want, log())
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func (s *setup) target(fingerprint string) join.Target {
	return join.Target{
		Fingerprint: fingerprint,
		User:        "teammate",
		Auth:        ssh.PublicKeys(s.userKey),
		Relay: &join.Hop{
			Host: "127.0.0.1", Port: s.vps.port, User: s.vps.user,
			Key: s.joinKey, Fingerprint: s.vps.fingerprint, RemotePort: s.remotePort,
		},
	}
}

func get(conn *join.Conn) (string, error) {
	hc := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) { return conn.DialWorkspace() },
	}}
	res, err := hc.Get("http://workspace/")
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return string(body), err
}

func TestThroughTheRelay(t *testing.T) {
	s := newSetup(t)
	r := runRelay(t, s.relayConfig(s.vps.fingerprint))
	waitState(t, r, relay.Connected, s.vps.log.String)

	conn, err := join.Dial(context.Background(), s.target(s.gateway.Fingerprint()))
	if err != nil {
		t.Fatalf("join through the relay: %v\nsshd log:\n%s", err, s.vps.log.String())
	}
	defer conn.Close()
	body, err := get(conn)
	if err != nil || body != "hello through the relay" {
		t.Fatalf("through the relay: %q %v", body, err)
	}
	if n := s.gateway.Connections(); n != 1 {
		t.Fatalf("gateway connections = %d", n)
	}

	// The joiner pins the gateway's key: a different fingerprint refuses it, even through a
	// VPS that's fine.
	if c, err := join.Dial(context.Background(), s.target("SHA256:"+strings.Repeat("A", 43))); err == nil {
		c.Close()
		t.Fatal("joined a gateway with another host key")
	}
}

// What the VPS lets each key do: the join key may only open the relay port, and listen
// nowhere; neither key runs anything.
func TestTheVPSKeysAreRestricted(t *testing.T) {
	s := newSetup(t)
	r := runRelay(t, s.relayConfig(s.vps.fingerprint))
	waitState(t, r, relay.Connected, s.vps.log.String)

	hop, err := ssh.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", s.vps.port), &ssh.ClientConfig{
		User: s.vps.user, Auth: []ssh.AuthMethod{ssh.PublicKeys(s.joinKey)},
		HostKeyCallback: relay.Pinned(s.vps.fingerprint, nil), Timeout: 10 * time.Second,
	})
	if err != nil {
		t.Fatalf("join key: %v\n%s", err, s.vps.log.String())
	}
	defer hop.Close()
	if c, err := hop.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", s.vps.port)); err == nil {
		c.Close()
		t.Fatal("the join key opened another port on the VPS")
	}
	if l, err := hop.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", freePort(t))); err == nil {
		l.Close()
		t.Fatal("the join key listened on the VPS")
	}
	if session, err := hop.NewSession(); err == nil {
		out, runErr := session.CombinedOutput("id")
		if runErr == nil || len(out) > 0 {
			t.Fatalf("the join key ran a command: %q", out)
		}
	}

	// The relay key can't listen on another port either.
	other := relay.Config(s.relayConfig(s.vps.fingerprint))
	other.RemotePort = freePort(t)
	r2 := runRelay(t, other)
	st := waitState(t, r2, relay.Offline, s.vps.log.String)
	if !strings.Contains(st.Error, "refused to listen") {
		t.Fatalf("listening elsewhere: %+v", st)
	}
}

func TestTheVPSHostKeyIsPinned(t *testing.T) {
	s := newSetup(t)
	wrong := "SHA256:" + strings.TrimRight(fmt.Sprintf("%x", sha256.Sum256([]byte("x")))[:43], "=")
	r := runRelay(t, s.relayConfig(wrong))
	st := waitState(t, r, relay.Offline, s.vps.log.String)
	if !strings.Contains(st.Error, "isn't the one set up") || !strings.Contains(st.Error, s.vps.fingerprint) {
		t.Fatalf("wrong VPS key: %+v", st)
	}
	// The relay key was never offered to it.
	if strings.Contains(s.vps.log.String(), "Accepted publickey") {
		t.Fatal("signed in to a VPS whose key didn't match")
	}
}

func TestTheRelayComesBack(t *testing.T) {
	s := newSetup(t)
	r := runRelay(t, s.relayConfig(s.vps.fingerprint))
	waitState(t, r, relay.Connected, s.vps.log.String)

	// The VPS goes away (its sshd, and with it the connection) and comes back.
	s.vps.stop()
	waitState(t, r, relay.Offline, s.vps.log.String)
	path := s.vps.cmd.Path
	s.vps.start(t, path)
	waitState(t, r, relay.Connected, s.vps.log.String)

	conn, err := join.Dial(context.Background(), s.target(s.gateway.Fingerprint()))
	if err != nil {
		t.Fatalf("after reconnecting: %v", err)
	}
	defer conn.Close()
	if body, err := get(conn); err != nil || body != "hello through the relay" {
		t.Fatalf("after reconnecting: %q %v", body, err)
	}
}

func TestConfigIsChecked(t *testing.T) {
	key, _ := newSigner(t)
	ok := relay.Config{Host: "vps", Port: 22, User: "u", Key: key, Fingerprint: "SHA256:x", RemotePort: 2222, OnConn: func(net.Conn) {}}
	if _, err := relay.New(ok); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*relay.Config){
		"no fingerprint": func(c *relay.Config) { c.Fingerprint = "" },
		"md5":            func(c *relay.Config) { c.Fingerprint = "MD5:aa" },
		"remote port 1":  func(c *relay.Config) { c.RemotePort = 1 },
		"port":           func(c *relay.Config) { c.Port = 70000 },
		"no key":         func(c *relay.Config) { c.Key = nil },
		"no host":        func(c *relay.Config) { c.Host = "" },
	} {
		c := ok
		change(&c)
		if _, err := relay.New(c); err == nil {
			t.Fatalf("%s: taken", name)
		}
	}
}
