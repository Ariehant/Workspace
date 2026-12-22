// Package gateway is the SSH gateway: teammates reach the Workspace server from anywhere over
// SSH, without a domain or a third-party service. It is only a road to that server, and does
// what main's TypeScript gateway (apps/server/src/ssh/gateway.ts) does:
//
//   - Who may connect: a person with a key they registered, whose account is enabled and in a
//     workspace; or, with the user name "invite" and a pending invite's token as the password,
//     someone joining (until the invite is used, revoked or expires; one connection at a time).
//   - What they may do: open a direct-tcpip forward to the destination "workspace" (any port),
//     which goes to the server's own HTTP port on loopback. No shell, exec, subsystems, other
//     destinations, Unix sockets or reverse forwards. Every request inside still needs the
//     person's sign-in.
//   - Revoking: deleting a key, removing someone, disabling them or revoking an invite closes
//     their connections and the forwards inside them at once (Revoke); every connection is also
//     checked again every minute, and a connection made with an invite ends after 15 minutes.
//   - Guessing: 10 failed sign-ins from one address in 10 minutes make it wait; an address may
//     hold only a few connections that haven't signed in, and those get 30 seconds to do so.
//
// The gateway never sees the server's database. It asks an [Authorizer] (the server, through
// package authz) about keys and invites, and an invite's token never leaves the gateway: only
// its SHA-256 does, which is what the server keeps.
package gateway

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	// Destination is the only host a forward may name: the server.
	Destination = "workspace"
	// InviteUser is the user name for joining with an invite's token as the password.
	InviteUser = "invite"
	// RelayAddress is the address connections arriving through the VPS relay count under.
	RelayAddress = "relay"

	// MaxFailures failed sign-ins from one address within FailureWindow make it wait.
	MaxFailures   = 10
	FailureWindow = 10 * time.Minute
	// MaxConnections is the most connections held at once, signed in or not.
	MaxConnections = 500
	// MaxPending is the most connections one address may hold before signing in (the relay's
	// address, which all its teammates share, may hold MaxConnections).
	MaxPending = 10
	// MaxForwards is the most forwards open at once in one connection.
	MaxForwards = 64
	// MaxInviteToken is the longest password tried as an invite token.
	MaxInviteToken = 200

	defaultAuthTimeout   = 30 * time.Second
	defaultInviteSession = 15 * time.Minute
	defaultRecheck       = time.Minute
	lookupTimeout        = 10 * time.Second
	dialTimeout          = 10 * time.Second
	// How long a revocation is remembered, for connections signing in while it arrived.
	recentRevocations = 2 * time.Minute
)

// Key is a registered public key, as the server describes it.
type Key struct {
	ID     string `json:"id"`
	UserID string `json:"userId"`
	// PublicKey in authorized_keys form ("ssh-ed25519 AAAA…").
	PublicKey string `json:"publicKey"`
	// Allowed: the person may use the gateway now (an enabled account in a workspace).
	Allowed bool `json:"allowed"`
}

// InviteStatus is where an invite stands.
type InviteStatus string

const (
	InviteValid    InviteStatus = "valid"
	InviteAccepted InviteStatus = "accepted"
	InviteRevoked  InviteStatus = "revoked"
	InviteExpired  InviteStatus = "expired"
)

// Invite is a workspace invite, as the server describes it.
type Invite struct {
	ID     string       `json:"id"`
	Status InviteStatus `json:"status"`
}

// Authorizer answers the gateway's questions about keys and invites. Lookups that find nothing
// return nil and no error; an error means the answer isn't known (the sign-in is refused, and a
// connection being checked again is left alone).
type Authorizer interface {
	KeyByFingerprint(ctx context.Context, fingerprint string) (*Key, error)
	KeyByID(ctx context.Context, id string) (*Key, error)
	// Invite looks an invite up by the SHA-256 of its token.
	Invite(ctx context.Context, tokenHash [32]byte) (*Invite, error)
	// Touch notes that a key was just used.
	Touch(ctx context.Context, keyID string) error
}

// EventKind says what a revocation is about.
type EventKind string

const (
	EventKey    EventKind = "key"    // a key was deleted
	EventUser   EventKind = "user"   // someone was removed, disabled or signed out everywhere
	EventInvite EventKind = "invite" // an invite was revoked
)

// Event is a revocation: the connections it names close at once.
type Event struct {
	Kind EventKind `json:"kind"`
	ID   string    `json:"id"`
}

// Config sets a gateway up.
type Config struct {
	// HostKey is the gateway's host key (LoadOrCreateHostKey).
	HostKey ssh.Signer
	// Upstream is the server's HTTP address, where forwards go: a loopback IP and a port.
	Upstream string
	Auth     Authorizer
	Log      *slog.Logger
	// For tests; zero means the defaults (30 s, 15 min, 1 min).
	AuthTimeout   time.Duration
	InviteSession time.Duration
	Recheck       time.Duration
}

// Gateway is a running SSH gateway.
type Gateway struct {
	cfg         Config
	fingerprint string
	log         *slog.Logger
	ctx         context.Context
	cancel      context.CancelFunc
	wg          sync.WaitGroup

	mu        sync.Mutex
	closed    bool
	sessions  map[*session]struct{}
	pending   map[string]int
	failures  map[string]*failures
	invites   map[string]*session // invite id → the connection using it
	recent    map[Event]time.Time
	listeners map[net.Listener]struct{}
}

type failures struct {
	count int
	since time.Time
}

type kind int

const (
	kindNone kind = iota
	kindKey
	kindInvite
)

// session is one connection. Its fields change under Gateway.mu.
type session struct {
	conn  net.Conn
	addr  string
	since time.Time

	kind       kind
	userID     string
	keyID      string
	inviteID   string
	inviteHash [32]byte
	// The invite this connection holds while signing in, and once signed in with it.
	reserved string

	forwards map[net.Conn]struct{}
	ended    bool
}

// New makes a gateway; it serves once given a listener (Serve) or connections (ServeConn).
func New(cfg Config) (*Gateway, error) {
	if cfg.HostKey == nil || cfg.Auth == nil {
		return nil, errors.New("gateway: a host key and an authorizer are needed")
	}
	if cfg.HostKey.PublicKey().Type() != ssh.KeyAlgoED25519 {
		return nil, errors.New("gateway: the host key must be ed25519")
	}
	if err := loopbackAddress(cfg.Upstream); err != nil {
		return nil, fmt.Errorf("gateway: upstream %q: %w", cfg.Upstream, err)
	}
	if cfg.AuthTimeout <= 0 {
		cfg.AuthTimeout = defaultAuthTimeout
	}
	if cfg.InviteSession <= 0 {
		cfg.InviteSession = defaultInviteSession
	}
	if cfg.Recheck <= 0 {
		cfg.Recheck = defaultRecheck
	}
	log := cfg.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	ctx, cancel := context.WithCancel(context.Background())
	g := &Gateway{
		cfg:         cfg,
		fingerprint: Fingerprint(cfg.HostKey.PublicKey()),
		log:         log,
		ctx:         ctx,
		cancel:      cancel,
		sessions:    map[*session]struct{}{},
		pending:     map[string]int{},
		failures:    map[string]*failures{},
		invites:     map[string]*session{},
		recent:      map[Event]time.Time{},
		listeners:   map[net.Listener]struct{}{},
	}
	g.wg.Add(1)
	go g.recheckLoop()
	return g, nil
}

func loopbackAddress(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return errors.New("must be a loopback IP address")
	}
	if port == "" || port == "0" {
		return errors.New("needs a port")
	}
	return nil
}

// Fingerprint is the host key's fingerprint, as invite codes and `ssh-keygen -l` show it.
func (g *Gateway) Fingerprint() string { return g.fingerprint }

// Connections is how many connections are signed in now.
func (g *Gateway) Connections() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	n := 0
	for s := range g.sessions {
		if s.kind != kindNone {
			n++
		}
	}
	return n
}

// Serve accepts connections from l until it's closed or the gateway is.
func (g *Gateway) Serve(l net.Listener) error {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return net.ErrClosed
	}
	g.listeners[l] = struct{}{}
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		delete(g.listeners, l)
		g.mu.Unlock()
	}()
	for {
		c, err := l.Accept()
		if err != nil {
			var temporary interface{ Timeout() bool }
			if errors.As(err, &temporary) && temporary.Timeout() {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			g.mu.Lock()
			closed := g.closed
			g.mu.Unlock()
			if closed {
				return nil
			}
			return err
		}
		addr := RelayAddress
		if tcp, ok := c.RemoteAddr().(*net.TCPAddr); ok {
			addr = tcp.IP.String()
		}
		go g.ServeConn(c, addr)
	}
}

// ServeConn runs one connection to its end; addr is the address its failed sign-ins count
// under (RelayAddress for connections that came through the VPS).
func (g *Gateway) ServeConn(c net.Conn, addr string) {
	s := &session{conn: c, addr: addr, since: time.Now(), forwards: map[net.Conn]struct{}{}}
	if !g.admit(s) {
		_ = c.Close()
		return
	}
	defer g.wg.Done()
	defer g.forget(s)
	timer := time.AfterFunc(g.cfg.AuthTimeout, func() {
		g.mu.Lock()
		signedIn := s.kind != kindNone
		g.mu.Unlock()
		if !signedIn {
			_ = c.Close()
		}
	})
	defer timer.Stop()

	sconn, chans, reqs, err := ssh.NewServerConn(c, g.serverConfig(s))
	if err != nil {
		return
	}
	defer sconn.Close()
	if !g.signedIn(s, sconn.Permissions) {
		return
	}
	timer.Stop()
	if s.kind == kindInvite {
		inviteTimer := time.AfterFunc(g.cfg.InviteSession, func() { g.end(s, "invite connection timed out") })
		defer inviteTimer.Stop()
	}

	// Global requests (tcpip-forward, streamlocal-forward, keepalives…) all get "no".
	go ssh.DiscardRequests(reqs)
	for ch := range chans {
		g.channel(s, ch)
	}
}

// admit counts a new connection in, unless there are too many.
func (g *Gateway) admit(s *session) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed || len(g.sessions) >= MaxConnections {
		return false
	}
	if s.addr != RelayAddress && g.pending[s.addr] >= MaxPending {
		return false
	}
	g.sessions[s] = struct{}{}
	g.pending[s.addr]++
	// Counted while closed is false, so Close waits for it.
	g.wg.Add(1)
	return true
}

func (g *Gateway) forget(s *session) {
	g.end(s, "")
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.sessions, s)
	if s.kind == kindNone {
		g.unpend(s.addr)
	}
	if s.reserved != "" && g.invites[s.reserved] == s {
		delete(g.invites, s.reserved)
	}
}

func (g *Gateway) unpend(addr string) {
	if g.pending[addr] <= 1 {
		delete(g.pending, addr)
	} else {
		g.pending[addr]--
	}
}

// signedIn records who a connection signed in as, from the permissions the SSH library kept
// for the key or password that actually succeeded.
func (g *Gateway) signedIn(s *session, perms *ssh.Permissions) bool {
	if perms == nil {
		return false
	}
	ext := perms.Extensions
	g.mu.Lock()
	defer g.mu.Unlock()
	if s.ended {
		return false
	}
	switch ext[extKind] {
	case "key":
		s.kind, s.keyID, s.userID = kindKey, ext[extKey], ext[extUser]
	case "invite":
		hash, err := hex.DecodeString(ext[extInviteHash])
		if err != nil || len(hash) != sha256.Size || s.reserved != ext[extInvite] {
			return false
		}
		s.kind, s.inviteID = kindInvite, ext[extInvite]
		copy(s.inviteHash[:], hash)
	default:
		return false
	}
	g.unpend(s.addr)
	// A revocation that arrived while this connection was signing in still counts.
	for _, ev := range []Event{{EventKey, s.keyID}, {EventUser, s.userID}, {EventInvite, s.inviteID}} {
		if ev.ID != "" {
			if _, ok := g.recent[ev]; ok {
				return false
			}
		}
	}
	return true
}

const (
	extKind       = "workspace-kind"
	extKey        = "workspace-key"
	extUser       = "workspace-user"
	extAllowed    = "workspace-allowed"
	extInvite     = "workspace-invite"
	extInviteHash = "workspace-invite-hash"
)

var errRefused = errors.New("not allowed")

func (g *Gateway) serverConfig(s *session) *ssh.ServerConfig {
	cfg := &ssh.ServerConfig{
		ServerVersion: "SSH-2.0-Workspace",
		MaxAuthTries:  6,
		// No SHA-1 signatures.
		PublicKeyAuthAlgorithms: []string{
			ssh.KeyAlgoED25519,
			ssh.KeyAlgoECDSA256, ssh.KeyAlgoECDSA384,
			ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256,
		},
		PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			return g.checkKey(s, key)
		},
		VerifiedPublicKeyCallback: func(_ ssh.ConnMetadata, _ ssh.PublicKey, perms *ssh.Permissions, _ string) (*ssh.Permissions, error) {
			return g.keyVerified(s, perms)
		},
		PasswordCallback: func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
			return g.checkInvite(s, meta.User(), password)
		},
	}
	cfg.AddHostKey(g.cfg.HostKey)
	return cfg
}

// checkKey: is this a registered key? (Asked before the client proves it holds the key, so it
// says nothing about whether its owner may connect: keyVerified does, after the signature.)
func (g *Gateway) checkKey(s *session, key ssh.PublicKey) (*ssh.Permissions, error) {
	if g.blocked(s.addr) {
		return nil, errRefused
	}
	if !acceptableKey(key) {
		g.failed(s.addr)
		return nil, errRefused
	}
	ctx, cancel := context.WithTimeout(g.ctx, lookupTimeout)
	defer cancel()
	found, err := g.cfg.Auth.KeyByFingerprint(ctx, Fingerprint(key))
	if err != nil {
		g.log.Warn("ssh key lookup failed", "err", err)
		return nil, errRefused
	}
	if found == nil || !sameKey(found.PublicKey, key) {
		g.failed(s.addr)
		return nil, errRefused
	}
	allowed := "no"
	if found.Allowed {
		allowed = "yes"
	}
	return &ssh.Permissions{Extensions: map[string]string{
		extKind: "key", extKey: found.ID, extUser: found.UserID, extAllowed: allowed,
	}}, nil
}

func sameKey(stored string, key ssh.PublicKey) bool {
	parsed, _, _, _, err := ssh.ParseAuthorizedKey([]byte(stored))
	if err != nil {
		return false
	}
	a, b := parsed.Marshal(), key.Marshal()
	return len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

func (g *Gateway) keyVerified(s *session, perms *ssh.Permissions) (*ssh.Permissions, error) {
	if perms == nil || perms.Extensions[extAllowed] != "yes" {
		g.failed(s.addr)
		return nil, errRefused
	}
	keyID := perms.Extensions[extKey]
	g.log.Info("ssh connected", "user", perms.Extensions[extUser], "addr", s.addr)
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		ctx, cancel := context.WithTimeout(g.ctx, lookupTimeout)
		defer cancel()
		_ = g.cfg.Auth.Touch(ctx, keyID)
	}()
	return perms, nil
}

func (g *Gateway) checkInvite(s *session, user string, password []byte) (*ssh.Permissions, error) {
	if g.blocked(s.addr) {
		return nil, errRefused
	}
	if user != InviteUser || len(password) == 0 || len(password) > MaxInviteToken {
		g.failed(s.addr)
		return nil, errRefused
	}
	hash := sha256.Sum256(password)
	ctx, cancel := context.WithTimeout(g.ctx, lookupTimeout)
	defer cancel()
	invite, err := g.cfg.Auth.Invite(ctx, hash)
	if err != nil {
		g.log.Warn("invite lookup failed", "err", err)
		return nil, errRefused
	}
	if invite == nil || invite.Status != InviteValid || invite.ID == "" {
		g.failed(s.addr)
		return nil, errRefused
	}
	// One connection per invite at a time.
	g.mu.Lock()
	holder, held := g.invites[invite.ID]
	if (held && holder != s) || (s.reserved != "" && s.reserved != invite.ID) {
		g.mu.Unlock()
		return nil, errRefused
	}
	g.invites[invite.ID] = s
	s.reserved = invite.ID
	g.mu.Unlock()
	g.log.Info("ssh connected with an invite", "invite", invite.ID, "addr", s.addr)
	return &ssh.Permissions{Extensions: map[string]string{
		extKind: "invite", extInvite: invite.ID, extInviteHash: hex.EncodeToString(hash[:]),
	}}, nil
}

func (g *Gateway) blocked(addr string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	f := g.failures[addr]
	if f == nil {
		return false
	}
	if time.Since(f.since) > FailureWindow {
		delete(g.failures, addr)
		return false
	}
	return f.count >= MaxFailures
}

func (g *Gateway) failed(addr string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	f := g.failures[addr]
	if f == nil || time.Since(f.since) > FailureWindow {
		g.failures[addr] = &failures{count: 1, since: time.Now()}
		return
	}
	f.count++
}

// forwardRequest is a direct-tcpip channel's payload (RFC 4254 § 7.2).
type forwardRequest struct {
	Host       string
	Port       uint32
	OriginHost string
	OriginPort uint32
}

func (g *Gateway) channel(s *session, ch ssh.NewChannel) {
	if ch.ChannelType() != "direct-tcpip" {
		_ = ch.Reject(ssh.Prohibited, "only forwards to the workspace")
		return
	}
	var req forwardRequest
	if err := ssh.Unmarshal(ch.ExtraData(), &req); err != nil || req.Host != Destination {
		_ = ch.Reject(ssh.Prohibited, "only forwards to the workspace")
		return
	}
	g.mu.Lock()
	full := len(s.forwards) >= MaxForwards
	g.mu.Unlock()
	if full {
		_ = ch.Reject(ssh.ResourceShortage, "too many forwards")
		return
	}
	up, err := net.DialTimeout("tcp", g.cfg.Upstream, dialTimeout)
	if err != nil {
		_ = ch.Reject(ssh.ConnectionFailed, "the server isn't answering")
		return
	}
	g.mu.Lock()
	if s.ended || len(s.forwards) >= MaxForwards {
		g.mu.Unlock()
		_ = up.Close()
		_ = ch.Reject(ssh.ResourceShortage, "too many forwards")
		return
	}
	s.forwards[up] = struct{}{}
	g.mu.Unlock()
	stream, chReqs, err := ch.Accept()
	if err != nil {
		g.dropForward(s, up)
		return
	}
	go ssh.DiscardRequests(chReqs)
	g.wg.Add(1)
	go func() {
		defer g.wg.Done()
		defer g.dropForward(s, up)
		pipe(stream, up)
	}()
}

func (g *Gateway) dropForward(s *session, up net.Conn) {
	g.mu.Lock()
	delete(s.forwards, up)
	g.mu.Unlock()
	_ = up.Close()
}

func pipe(stream ssh.Channel, up net.Conn) {
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(up, stream)
		if tcp, ok := up.(*net.TCPConn); ok {
			_ = tcp.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(stream, up)
		_ = stream.CloseWrite()
		done <- struct{}{}
	}()
	<-done
	<-done
	_ = stream.Close()
}

// end closes a connection and every forward in it.
func (g *Gateway) end(s *session, why string) {
	g.mu.Lock()
	if s.ended {
		g.mu.Unlock()
		return
	}
	s.ended = true
	forwards := make([]net.Conn, 0, len(s.forwards))
	for up := range s.forwards {
		forwards = append(forwards, up)
	}
	user := s.userID
	g.mu.Unlock()
	if why != "" {
		g.log.Info("ssh connection closed", "why", why, "user", user, "addr", s.addr)
	}
	_ = s.conn.Close()
	for _, up := range forwards {
		_ = up.Close()
	}
}

// Revoke closes the connections an event names, and the forwards in them.
func (g *Gateway) Revoke(ev Event) {
	if ev.ID == "" {
		return
	}
	g.mu.Lock()
	g.recent[ev] = time.Now()
	var hit []*session
	for s := range g.sessions {
		switch {
		case ev.Kind == EventKey && s.keyID == ev.ID,
			ev.Kind == EventUser && s.userID == ev.ID,
			ev.Kind == EventInvite && (s.inviteID == ev.ID || s.reserved == ev.ID):
			hit = append(hit, s)
		}
	}
	g.mu.Unlock()
	for _, s := range hit {
		g.end(s, string(ev.Kind)+" revoked")
	}
}

func (g *Gateway) recheckLoop() {
	defer g.wg.Done()
	ticker := time.NewTicker(g.cfg.Recheck)
	defer ticker.Stop()
	for {
		select {
		case <-g.ctx.Done():
			return
		case <-ticker.C:
			g.CheckAll()
		}
	}
}

// CheckAll checks every signed-in connection again: keys still there, people still allowed,
// invites still open and young enough. (Also run when the revocation feed reconnects, as
// events may have been missed meanwhile.)
func (g *Gateway) CheckAll() {
	g.mu.Lock()
	now := time.Now()
	for addr, f := range g.failures {
		if now.Sub(f.since) > FailureWindow {
			delete(g.failures, addr)
		}
	}
	for ev, at := range g.recent {
		if now.Sub(at) > recentRevocations {
			delete(g.recent, ev)
		}
	}
	type check struct {
		s          *session
		kind       kind
		keyID      string
		inviteHash [32]byte
		since      time.Time
	}
	var checks []check
	for s := range g.sessions {
		if s.kind != kindNone && !s.ended {
			checks = append(checks, check{s, s.kind, s.keyID, s.inviteHash, s.since})
		}
	}
	g.mu.Unlock()

	for _, c := range checks {
		ctx, cancel := context.WithTimeout(g.ctx, lookupTimeout)
		switch c.kind {
		case kindKey:
			key, err := g.cfg.Auth.KeyByID(ctx, c.keyID)
			if err != nil {
				g.log.Warn("ssh check failed", "err", err)
			} else if key == nil || !key.Allowed {
				g.end(c.s, "access ended")
			}
		case kindInvite:
			if time.Since(c.since) > g.cfg.InviteSession {
				g.end(c.s, "invite connection timed out")
				break
			}
			invite, err := g.cfg.Auth.Invite(ctx, c.inviteHash)
			if err != nil {
				g.log.Warn("ssh check failed", "err", err)
			} else if invite == nil || (invite.Status != InviteValid && invite.Status != InviteAccepted) {
				g.end(c.s, "invite ended")
			}
		}
		cancel()
	}
}

// Close stops listening, closes every connection and waits for them to end.
func (g *Gateway) Close() error {
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return nil
	}
	g.closed = true
	listeners := make([]net.Listener, 0, len(g.listeners))
	for l := range g.listeners {
		listeners = append(listeners, l)
	}
	sessions := make([]*session, 0, len(g.sessions))
	for s := range g.sessions {
		sessions = append(sessions, s)
	}
	g.mu.Unlock()
	g.cancel()
	for _, l := range listeners {
		_ = l.Close()
	}
	for _, s := range sessions {
		g.end(s, "")
	}
	g.wg.Wait()
	return nil
}
