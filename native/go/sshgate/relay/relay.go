// Package relay is the VPS relay: for a server teammates can't reach directly (behind
// carrier-grade NAT, with no port open at home), the gateway keeps an SSH connection out to a
// VPS of its owner's and asks it to listen on its own loopback, 127.0.0.1:RemotePort (a reverse
// forward). Teammates connect to the VPS with the join key, open that port, and run their SSH
// connection to the gateway through it (package join): the VPS only passes encrypted bytes
// along, and can't read them or sign anyone in.
//
// On the VPS both keys are restricted in authorized_keys (OpenSSH 7.8 or later):
//
//	restrict,port-forwarding,permitlisten="127.0.0.1:R",permitopen="127.0.0.1:R",command="/bin/false" <server key>
//	restrict,port-forwarding,permitlisten="127.0.0.1:1",permitopen="127.0.0.1:R",command="/bin/false" <join key>
//
// The VPS's host key must have the configured fingerprint, checked before the relay key is
// offered. The connection is kept up with keepalives, and made again with backoff (1 s,
// doubling, at most a minute), as main's relay (apps/server/src/ssh/relay.ts) does.
package relay

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

const (
	defaultMinBackoff = time.Second
	defaultMaxBackoff = time.Minute
	defaultKeepAlive  = 15 * time.Second
	keepAliveMisses   = 3
	connectTimeout    = 20 * time.Second
)

// Config sets the relay up.
type Config struct {
	Host string
	Port int
	User string
	// Key is the server's relay key.
	Key ssh.Signer
	// Fingerprint is the VPS's host key fingerprint ("SHA256:…").
	Fingerprint string
	// RemotePort is the port the VPS listens on, on its loopback, for teammates.
	RemotePort int
	// OnConn gets each teammate's connection arriving through the VPS; it owns it.
	OnConn func(net.Conn)
	Log    *slog.Logger
	// For tests; zero means the defaults (1 s, 1 min, 15 s).
	MinBackoff, MaxBackoff, KeepAlive time.Duration
}

// Status says how the relay stands.
type Status string

const (
	Connecting Status = "connecting"
	Connected  Status = "connected"
	Offline    Status = "offline"
)

// State is the relay's status, and why it's offline.
type State struct {
	Status Status `json:"state"`
	Error  string `json:"error,omitempty"`
}

// Relay keeps the connection to the VPS.
type Relay struct {
	cfg   Config
	log   *slog.Logger
	mu    sync.Mutex
	state State
}

// New checks the configuration; Run connects.
func New(cfg Config) (*Relay, error) {
	switch {
	case cfg.Host == "" || cfg.User == "":
		return nil, errors.New("relay: a host and a user are needed")
	case cfg.Port <= 0 || cfg.Port > 65535:
		return nil, errors.New("relay: port out of range")
	case cfg.RemotePort <= 1 || cfg.RemotePort > 65535:
		return nil, errors.New("relay: remote port out of range")
	case cfg.Key == nil || cfg.OnConn == nil:
		return nil, errors.New("relay: a key and a connection handler are needed")
	case !strings.HasPrefix(cfg.Fingerprint, "SHA256:"):
		return nil, errors.New("relay: the VPS's fingerprint is needed (SHA256:…)")
	}
	if cfg.MinBackoff <= 0 {
		cfg.MinBackoff = defaultMinBackoff
	}
	if cfg.MaxBackoff <= 0 {
		cfg.MaxBackoff = defaultMaxBackoff
	}
	if cfg.KeepAlive <= 0 {
		cfg.KeepAlive = defaultKeepAlive
	}
	log := cfg.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Relay{cfg: cfg, log: log, state: State{Status: Connecting}}, nil
}

// State is how the relay stands now.
func (r *Relay) State() State {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.state
}

func (r *Relay) set(s State) {
	r.mu.Lock()
	r.state = s
	r.mu.Unlock()
}

// Run keeps the relay up until ctx ends.
func (r *Relay) Run(ctx context.Context) {
	backoff := r.cfg.MinBackoff
	for ctx.Err() == nil {
		r.set(State{Status: Connecting})
		connected, problem := r.once(ctx)
		if ctx.Err() != nil {
			return
		}
		if connected {
			backoff = r.cfg.MinBackoff
		}
		r.set(State{Status: Offline, Error: problem})
		r.log.Warn("ssh relay offline", "error", problem)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(2*backoff, r.cfg.MaxBackoff)
	}
}

// Pinned is a host key check that takes only the key with this fingerprint, and notes the
// fingerprint it was shown in seen (for saying what went wrong).
func Pinned(fingerprint string, seen *string) ssh.HostKeyCallback {
	return func(_ string, _ net.Addr, key ssh.PublicKey) error {
		got := ssh.FingerprintSHA256(key)
		if seen != nil {
			*seen = got
		}
		if subtle.ConstantTimeCompare([]byte(got), []byte(fingerprint)) != 1 {
			return fmt.Errorf("host key %s isn't the pinned one", got)
		}
		return nil
	}
}

// once makes one connection and serves it until it ends; connected says whether the VPS
// listened for us, problem why it ended.
func (r *Relay) once(ctx context.Context) (connected bool, problem string) {
	addr := net.JoinHostPort(r.cfg.Host, strconv.Itoa(r.cfg.Port))
	dialer := net.Dialer{Timeout: connectTimeout, KeepAlive: 30 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return false, fmt.Sprintf("Can't reach the VPS at %s (%v).", addr, err)
	}
	var seen string
	_ = conn.SetDeadline(time.Now().Add(connectTimeout))
	sconn, chans, reqs, err := ssh.NewClientConn(conn, addr, &ssh.ClientConfig{
		User:            r.cfg.User,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(r.cfg.Key)},
		HostKeyCallback: Pinned(r.cfg.Fingerprint, &seen),
		Timeout:         connectTimeout,
	})
	if err != nil {
		_ = conn.Close()
		return false, r.problem(err, seen)
	}
	_ = conn.SetDeadline(time.Time{})
	client := ssh.NewClient(sconn, chans, reqs)
	defer client.Close()

	listener, err := client.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(r.cfg.RemotePort)))
	if err != nil {
		return false, fmt.Sprintf("The VPS refused to listen on port %d (taken, or not allowed for the key).", r.cfg.RemotePort)
	}
	defer listener.Close()
	r.set(State{Status: Connected})
	r.log.Info("ssh relay connected", "host", r.cfg.Host, "remotePort", r.cfg.RemotePort)

	stop := make(chan struct{})
	defer close(stop)
	go func() {
		select {
		case <-ctx.Done():
			_ = client.Close()
		case <-stop:
		}
	}()
	go r.keepAlive(client, stop)

	for {
		c, err := listener.Accept()
		if err != nil {
			break
		}
		go r.cfg.OnConn(c)
	}
	return true, "The connection to the VPS closed."
}

// keepAlive closes the connection after a few keepalives go unanswered.
func (r *Relay) keepAlive(client *ssh.Client, stop <-chan struct{}) {
	ticker := time.NewTicker(r.cfg.KeepAlive)
	defer ticker.Stop()
	var pending atomic.Bool
	misses := 0
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}
		if pending.Load() {
			misses++
			if misses >= keepAliveMisses {
				r.log.Warn("ssh relay keepalives unanswered")
				_ = client.Close()
				return
			}
			continue
		}
		misses = 0
		pending.Store(true)
		go func() {
			_, _, _ = client.SendRequest("keepalive@openssh.com", true, nil)
			pending.Store(false)
		}()
	}
}

func (r *Relay) problem(err error, seen string) string {
	if seen != "" && seen != r.cfg.Fingerprint {
		return fmt.Sprintf("The VPS's SSH key isn't the one set up (it is %s).", seen)
	}
	if strings.Contains(err.Error(), "unable to authenticate") {
		return "The VPS didn't take the relay key."
	}
	return fmt.Sprintf("Can't reach the VPS at %s:%d (%v).", r.cfg.Host, r.cfg.Port, err)
}
