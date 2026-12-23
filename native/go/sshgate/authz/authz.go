// Package authz is how the gateway asks the Workspace server about keys and invites, and hears
// about revocations: a small JSON API over HTTP on a Unix socket, the gateway being a separate,
// unprivileged process that never sees the database.
//
// Both sides hold a shared secret (32 random bytes) and authenticate every message with it, in
// both directions, so neither a local process that reaches the socket nor one that manages to
// put its own socket at that path can ask or answer in the other's name. The secret itself is
// never sent.
//
// Requests carry three headers:
//
//	Sshgate-Time   Unix seconds; the server refuses a request more than 60 s off
//	Sshgate-Nonce  16 random bytes, hex; the server refuses one it has seen
//	Sshgate-Mac    hex HMAC-SHA256(secret, frame("sshgate-req-v1", time, nonce, method, path, body))
//
// and every response one:
//
//	Sshgate-Mac    hex HMAC-SHA256(secret, frame("sshgate-res-v1", nonce, status, body))
//
// where frame is each part's length as a big-endian uint32 followed by the part. The gateway
// doesn't read a body whose MAC is wrong. The calls are:
//
//	POST /v1/keys/by-fingerprint  {"fingerprint":"SHA256:…"}   → {"key":Key|null}
//	POST /v1/keys/by-id           {"id":"…"}                   → {"key":Key|null}
//	POST /v1/invites/lookup       {"tokenHash":"<64 hex>"}     → {"invite":Invite|null}
//	POST /v1/keys/touch           {"id":"…"}                   → {}
//	GET  /v1/events                                            → NDJSON, one event per line
//
// Key is {"id","userId","publicKey","allowed"} and Invite {"id","status"} (gateway.Key,
// gateway.Invite). An invite is looked up by the SHA-256 of its token, which is what the server
// keeps; the token stays in the gateway. Each events line is
// {"seq":n,"kind":"key|user|invite|ping","id":"…","mac":"<hex>"} with
// mac = HMAC(secret, frame("sshgate-evt-v1", nonce, seq, kind, id)), seq counting 1, 2, 3… in
// the stream; a "ping" comes first and then at least every 15 s, and the gateway reconnects after 45 s
// without a line (then checks every connection again, as it may have missed events).
package authz

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"workspace/sshgate/gateway"
)

const (
	// SecretBytes is the shared secret's length.
	SecretBytes = 32
	// MaxSkew is how far a request's time may be from the server's.
	MaxSkew = 60 * time.Second
	// PingEvery is how often the server sends a ping on the events stream at least.
	PingEvery = 15 * time.Second

	headerTime  = "Sshgate-Time"
	headerNonce = "Sshgate-Nonce"
	headerMac   = "Sshgate-Mac"

	labelRequest  = "sshgate-req-v1"
	labelResponse = "sshgate-res-v1"
	labelEvent    = "sshgate-evt-v1"

	maxBody      = 64 << 10
	maxEventLine = 4 << 10
	callTimeout  = 10 * time.Second
	silenceLimit = 3 * PingEvery
	maxBackoff   = 30 * time.Second
)

// ParseSecret reads the shared secret written as 64 hex digits.
func ParseSecret(text string) ([]byte, error) {
	secret, err := hex.DecodeString(strings.TrimSpace(text))
	if err != nil || len(secret) != SecretBytes {
		return nil, fmt.Errorf("the shared secret is %d bytes as hex (%d digits)", SecretBytes, 2*SecretBytes)
	}
	return secret, nil
}

func mac(secret []byte, label string, parts ...[]byte) []byte {
	h := hmac.New(sha256.New, secret)
	var n [4]byte
	for _, p := range append([][]byte{[]byte(label)}, parts...) {
		binary.BigEndian.PutUint32(n[:], uint32(len(p)))
		h.Write(n[:])
		h.Write(p)
	}
	return h.Sum(nil)
}

func macOK(want []byte, got string) bool {
	decoded, err := hex.DecodeString(got)
	return err == nil && hmac.Equal(want, decoded)
}

// Client asks the server; it implements gateway.Authorizer.
type Client struct {
	secret []byte
	calls  *http.Client
	events *http.Client
}

var _ gateway.Authorizer = (*Client)(nil)

// New is a client for the server listening on the Unix socket at socket.
func New(socket string, secret []byte) (*Client, error) {
	if len(secret) != SecretBytes {
		return nil, errors.New("authz: the shared secret must be 32 bytes")
	}
	transport := func() *http.Transport {
		return &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", socket)
			},
			DisableCompression: true,
			MaxIdleConns:       4,
			IdleConnTimeout:    time.Minute,
			Proxy:              nil,
		}
	}
	return &Client{
		secret: append([]byte(nil), secret...),
		calls:  &http.Client{Transport: transport(), Timeout: callTimeout},
		events: &http.Client{Transport: transport()},
	}, nil
}

// ErrBadAnswer means the server's answer didn't carry a valid MAC, or wasn't readable.
var ErrBadAnswer = errors.New("authz: the server's answer isn't authentic")

func (c *Client) request(ctx context.Context, method, path string, body []byte) (*http.Request, []byte, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return nil, nil, err
	}
	nonceHex := hex.EncodeToString(nonce)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	req, err := http.NewRequestWithContext(ctx, method, "http://sshgate"+path, bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set(headerTime, ts)
	req.Header.Set(headerNonce, nonceHex)
	req.Header.Set(headerMac, hex.EncodeToString(
		mac(c.secret, labelRequest, []byte(ts), []byte(nonceHex), []byte(method), []byte(path), body)))
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return req, []byte(nonceHex), nil
}

func (c *Client) call(ctx context.Context, path string, in, out any) error {
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, nonce, err := c.request(ctx, http.MethodPost, path, body)
	if err != nil {
		return err
	}
	res, err := c.calls.Do(req)
	if err != nil {
		return fmt.Errorf("authz: %w", err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		return fmt.Errorf("authz: %w", err)
	}
	if len(data) > maxBody {
		return ErrBadAnswer
	}
	want := mac(c.secret, labelResponse, nonce, []byte(strconv.Itoa(res.StatusCode)), data)
	if !macOK(want, res.Header.Get(headerMac)) {
		return ErrBadAnswer
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("authz: %s answered %d", path, res.StatusCode)
	}
	if err := json.Unmarshal(data, out); err != nil {
		return ErrBadAnswer
	}
	return nil
}

type keyAnswer struct {
	Key *gateway.Key `json:"key"`
}

type inviteAnswer struct {
	Invite *gateway.Invite `json:"invite"`
}

func (c *Client) KeyByFingerprint(ctx context.Context, fingerprint string) (*gateway.Key, error) {
	var out keyAnswer
	if err := c.call(ctx, "/v1/keys/by-fingerprint", map[string]string{"fingerprint": fingerprint}, &out); err != nil {
		return nil, err
	}
	return out.Key, nil
}

func (c *Client) KeyByID(ctx context.Context, id string) (*gateway.Key, error) {
	var out keyAnswer
	if err := c.call(ctx, "/v1/keys/by-id", map[string]string{"id": id}, &out); err != nil {
		return nil, err
	}
	if out.Key != nil && out.Key.ID != id {
		return nil, ErrBadAnswer
	}
	return out.Key, nil
}

func (c *Client) Invite(ctx context.Context, tokenHash [32]byte) (*gateway.Invite, error) {
	var out inviteAnswer
	in := map[string]string{"tokenHash": hex.EncodeToString(tokenHash[:])}
	if err := c.call(ctx, "/v1/invites/lookup", in, &out); err != nil {
		return nil, err
	}
	return out.Invite, nil
}

func (c *Client) Touch(ctx context.Context, keyID string) error {
	var out struct{}
	return c.call(ctx, "/v1/keys/touch", map[string]string{"id": keyID}, &out)
}

type eventLine struct {
	Seq  uint64 `json:"seq"`
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Mac  string `json:"mac"`
}

// Events follows the server's revocations until ctx ends, passing each to onEvent, and
// reconnecting with backoff (1 s, doubling, at most 30 s) whenever the stream breaks, goes
// quiet or carries anything not authentic. onConnect runs each time the stream is up, so the
// caller can check its connections again for events it may have missed.
func (c *Client) Events(ctx context.Context, onEvent func(gateway.Event), onConnect func()) {
	backoff := time.Second
	for ctx.Err() == nil {
		connected, _ := c.follow(ctx, onEvent, onConnect)
		if connected {
			backoff = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(2*backoff, maxBackoff)
	}
}

// follow reads one events stream; connected says whether it got as far as a valid line.
func (c *Client) follow(ctx context.Context, onEvent func(gateway.Event), onConnect func()) (connected bool, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, nonce, err := c.request(ctx, http.MethodGet, "/v1/events", nil)
	if err != nil {
		return false, err
	}
	res, err := c.events.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false, fmt.Errorf("authz: events answered %d", res.StatusCode)
	}
	// Quiet for too long: drop the stream (cancelling ctx ends the read below).
	silence := time.AfterFunc(silenceLimit, cancel)
	defer silence.Stop()
	scanner := bufio.NewScanner(res.Body)
	scanner.Buffer(make([]byte, 0, 1024), maxEventLine)
	var seq uint64
	for scanner.Scan() {
		var line eventLine
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			return connected, ErrBadAnswer
		}
		want := mac(c.secret, labelEvent, nonce, []byte(strconv.FormatUint(line.Seq, 10)), []byte(line.Kind), []byte(line.ID))
		if line.Seq != seq+1 || !macOK(want, line.Mac) {
			return connected, ErrBadAnswer
		}
		seq = line.Seq
		silence.Reset(silenceLimit)
		if !connected {
			connected = true
			if onConnect != nil {
				onConnect()
			}
		}
		switch gateway.EventKind(line.Kind) {
		case gateway.EventKey, gateway.EventUser, gateway.EventInvite:
			onEvent(gateway.Event{Kind: gateway.EventKind(line.Kind), ID: line.ID})
		case "ping":
		default:
			// A kind this gateway doesn't know: ignore it (an older gateway, a newer server).
		}
	}
	if err := scanner.Err(); err != nil {
		return connected, err
	}
	return connected, io.EOF
}
