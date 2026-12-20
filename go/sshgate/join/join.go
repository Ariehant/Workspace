// Package join is a teammate's side: an SSH connection to the gateway, straight to it or
// through the owner's VPS relay, with the gateway's host key pinned (the fingerprint comes in
// the invite code, so there's no trust on first use). Through the relay, the connection to
// the gateway runs inside a forward the VPS opens to its loopback port: the VPS sees only
// ciphertext.
package join

import (
	"context"
	"errors"
	"net"
	"strconv"
	"time"

	"golang.org/x/crypto/ssh"

	"workspace/sshgate/gateway"
	"workspace/sshgate/relay"
)

const connectTimeout = 20 * time.Second

// Hop is the VPS to go through.
type Hop struct {
	Host string
	Port int
	User string
	// Key is the join key.
	Key ssh.Signer
	// Fingerprint is the VPS's host key fingerprint.
	Fingerprint string
	// RemotePort is where the gateway's reverse forward listens on the VPS.
	RemotePort int
}

// Target is the gateway to reach.
type Target struct {
	// Address is the gateway's host:port (unused through a relay).
	Address string
	// Fingerprint is the gateway's host key fingerprint, from the invite code.
	Fingerprint string
	// User and Auth sign in: any user name with a key, or gateway.InviteUser with the invite's
	// token as the password (ssh.Password).
	User string
	Auth ssh.AuthMethod
	// Relay, when set, is the VPS to go through.
	Relay *Hop
}

// Conn is a connection to the gateway.
type Conn struct {
	*ssh.Client
	hop *ssh.Client
}

// Close ends the connection, and the one to the VPS if there was one.
func (c *Conn) Close() error {
	err := c.Client.Close()
	if c.hop != nil {
		err = errors.Join(err, c.hop.Close())
	}
	return err
}

// DialWorkspace opens a forward to the server through the gateway.
func (c *Conn) DialWorkspace() (net.Conn, error) {
	return c.Dial("tcp", net.JoinHostPort(gateway.Destination, "80"))
}

// Dial connects to the gateway and signs in.
func Dial(ctx context.Context, t Target) (*Conn, error) {
	if t.Auth == nil || t.Fingerprint == "" {
		return nil, errors.New("join: sign-in and the gateway's fingerprint are needed")
	}
	config := &ssh.ClientConfig{
		User:            t.User,
		Auth:            []ssh.AuthMethod{t.Auth},
		HostKeyCallback: relay.Pinned(t.Fingerprint, nil),
		Timeout:         connectTimeout,
	}
	if t.Relay == nil {
		dialer := net.Dialer{Timeout: connectTimeout}
		raw, err := dialer.DialContext(ctx, "tcp", t.Address)
		if err != nil {
			return nil, err
		}
		client, err := handshake(raw, t.Address, config)
		if err != nil {
			return nil, err
		}
		return &Conn{Client: client}, nil
	}

	h := t.Relay
	hopAddr := net.JoinHostPort(h.Host, strconv.Itoa(h.Port))
	dialer := net.Dialer{Timeout: connectTimeout}
	raw, err := dialer.DialContext(ctx, "tcp", hopAddr)
	if err != nil {
		return nil, err
	}
	hop, err := handshake(raw, hopAddr, &ssh.ClientConfig{
		User:            h.User,
		Auth:            []ssh.AuthMethod{ssh.PublicKeys(h.Key)},
		HostKeyCallback: relay.Pinned(h.Fingerprint, nil),
		Timeout:         connectTimeout,
	})
	if err != nil {
		return nil, err
	}
	tunnel, err := hop.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(h.RemotePort)))
	if err != nil {
		_ = hop.Close()
		return nil, err
	}
	client, err := handshake(tunnel, "gateway", config)
	if err != nil {
		_ = hop.Close()
		return nil, err
	}
	return &Conn{Client: client, hop: hop}, nil
}

func handshake(raw net.Conn, addr string, config *ssh.ClientConfig) (*ssh.Client, error) {
	// A forward through the VPS has no deadlines, so a timer bounds the handshake.
	timer := time.AfterFunc(connectTimeout, func() { _ = raw.Close() })
	conn, chans, reqs, err := ssh.NewClientConn(raw, addr, config)
	if !timer.Stop() && err == nil {
		err = errors.New("join: timed out")
		_ = conn.Close()
	}
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	return ssh.NewClient(conn, chans, reqs), nil
}
