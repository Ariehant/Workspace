package authz

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"sync"
	"time"

	"workspace/sshgate/gateway"
)

// Backend is the server's side of the API: its answers about keys and invites, and its feed
// of revocations.
type Backend interface {
	gateway.Authorizer
	// Subscribe returns revocations as they happen, until cancel is called.
	Subscribe() (events <-chan gateway.Event, cancel func())
}

// Handler is the server's side of the API, the reference for other implementations (main's
// Node server would answer the same way). It checks each request's time, nonce and MAC,
// answers with a MAC, and refuses everything else with 401.
type Handler struct {
	secret  []byte
	backend Backend

	mu   sync.Mutex
	seen map[string]time.Time // nonces within MaxSkew
}

// NewHandler serves backend's answers to holders of secret.
func NewHandler(secret []byte, backend Backend) *Handler {
	return &Handler{secret: append([]byte(nil), secret...), backend: backend, seen: map[string]time.Time{}}
}

func (h *Handler) authentic(r *http.Request, body []byte) (nonce string, ok bool) {
	ts, nonce := r.Header.Get(headerTime), r.Header.Get(headerNonce)
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		return "", false
	}
	if skew := time.Since(time.Unix(sec, 0)); skew > MaxSkew || skew < -MaxSkew {
		return "", false
	}
	if raw, err := hex.DecodeString(nonce); err != nil || len(raw) != 16 {
		return "", false
	}
	want := mac(h.secret, labelRequest, []byte(ts), []byte(nonce), []byte(r.Method), []byte(r.URL.Path), body)
	if !macOK(want, r.Header.Get(headerMac)) {
		return "", false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	for n, at := range h.seen {
		if now.Sub(at) > 2*MaxSkew {
			delete(h.seen, n)
		}
	}
	if _, replayed := h.seen[nonce]; replayed {
		return "", false
	}
	h.seen[nonce] = now
	return nonce, true
}

func (h *Handler) answer(w http.ResponseWriter, nonce string, status int, out any) {
	body, err := json.Marshal(out)
	if err != nil {
		status, body = http.StatusInternalServerError, []byte("{}")
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(headerMac, hex.EncodeToString(
		mac(h.secret, labelResponse, []byte(nonce), []byte(strconv.Itoa(status)), body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		http.Error(w, "", http.StatusRequestEntityTooLarge)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == "/v1/events" && len(body) == 0 {
		nonce, ok := h.authentic(r, nil)
		if !ok {
			http.Error(w, "", http.StatusUnauthorized)
			return
		}
		h.events(w, r, nonce)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "", http.StatusMethodNotAllowed)
		return
	}
	nonce, ok := h.authentic(r, body)
	if !ok {
		http.Error(w, "", http.StatusUnauthorized)
		return
	}
	var in struct {
		Fingerprint string `json:"fingerprint"`
		ID          string `json:"id"`
		TokenHash   string `json:"tokenHash"`
	}
	if err := json.Unmarshal(body, &in); err != nil {
		h.answer(w, nonce, http.StatusBadRequest, struct{}{})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), callTimeout)
	defer cancel()
	switch r.URL.Path {
	case "/v1/keys/by-fingerprint":
		key, err := h.backend.KeyByFingerprint(ctx, in.Fingerprint)
		h.keyAnswer(w, nonce, key, err)
	case "/v1/keys/by-id":
		key, err := h.backend.KeyByID(ctx, in.ID)
		h.keyAnswer(w, nonce, key, err)
	case "/v1/invites/lookup":
		raw, err := hex.DecodeString(in.TokenHash)
		if err != nil || len(raw) != 32 {
			h.answer(w, nonce, http.StatusBadRequest, struct{}{})
			return
		}
		invite, err := h.backend.Invite(ctx, [32]byte(raw))
		if err != nil {
			h.answer(w, nonce, http.StatusInternalServerError, struct{}{})
			return
		}
		h.answer(w, nonce, http.StatusOK, inviteAnswer{Invite: invite})
	case "/v1/keys/touch":
		if err := h.backend.Touch(ctx, in.ID); err != nil {
			h.answer(w, nonce, http.StatusInternalServerError, struct{}{})
			return
		}
		h.answer(w, nonce, http.StatusOK, struct{}{})
	default:
		h.answer(w, nonce, http.StatusNotFound, struct{}{})
	}
}

func (h *Handler) keyAnswer(w http.ResponseWriter, nonce string, key *gateway.Key, err error) {
	if err != nil {
		h.answer(w, nonce, http.StatusInternalServerError, struct{}{})
		return
	}
	h.answer(w, nonce, http.StatusOK, keyAnswer{Key: key})
}

func (h *Handler) events(w http.ResponseWriter, r *http.Request, nonce string) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "", http.StatusInternalServerError)
		return
	}
	events, cancel := h.backend.Subscribe()
	defer cancel()
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	var seq uint64
	send := func(kind, id string) bool {
		seq++
		line, _ := json.Marshal(eventLine{
			Seq: seq, Kind: kind, ID: id,
			Mac: hex.EncodeToString(mac(h.secret, labelEvent, []byte(nonce), []byte(strconv.FormatUint(seq, 10)), []byte(kind), []byte(id))),
		})
		if _, err := w.Write(append(line, '\n')); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}
	if !send("ping", "") {
		return
	}
	ping := time.NewTicker(PingEvery)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ping.C:
			if !send("ping", "") {
				return
			}
		case ev, open := <-events:
			if !open || !send(string(ev.Kind), ev.ID) {
				return
			}
		}
	}
}
