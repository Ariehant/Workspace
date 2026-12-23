package wsffi

import (
	"bytes"
	"errors"
	"fmt"
	"sync"
	"testing"
)

// must stops the test (by panicking, which fails it) when a setup step fails.
func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func TestTheWholeRoad(t *testing.T) {
	if Version() == "" {
		t.Fatal("no version")
	}
	alice := must(NewDevice())
	defer alice.Close()
	bob := must(NewDevice())
	defer bob.Close()
	key := must(NewScopeKey("team", 0))
	defer key.Close()

	// The device survives its secret.
	secret := must(alice.Secret())
	again := must(DeviceFromSecret(secret))
	if must(again.Public()) != must(alice.Public()) {
		t.Fatal("device from secret differs")
	}
	again.Close()
	clear(secret)

	env := must(SealEnvelope(alice, must(bob.Public()), key))
	bobsKey, sender, err := OpenEnvelope(bob, env)
	if err != nil {
		t.Fatal(err)
	}
	defer bobsKey.Close()
	alicePub := must(alice.Public())
	if !bytes.Equal(sender[:], alicePub[:32]) {
		t.Fatal("the envelope doesn't name Alice")
	}
	if _, _, err := OpenEnvelope(alice, env); !errors.Is(err, ErrWrongContext) {
		t.Fatalf("Alice opened Bob's envelope: %v", err)
	}

	ring := must(NewKeyring())
	defer ring.Close()
	if err := ring.Insert(bobsKey); err != nil {
		t.Fatal(err)
	}

	sealed := must(SealUpdate(alice, key, "ws-1", "doc-1", []byte("a Yjs update")))
	h := must(VerifyUpdate("ws-1", "doc-1", sealed))
	if h.Scope != "team" || h.Epoch != 0 || !bytes.Equal(h.Author[:], alicePub[:32]) {
		t.Fatalf("header %+v", h)
	}
	_, update, err := OpenUpdate(ring, "ws-1", "doc-1", sealed)
	if err != nil || string(update) != "a Yjs update" {
		t.Fatalf("open: %q %v", update, err)
	}
	if _, err := VerifyUpdate("ws-1", "doc-2", sealed); !errors.Is(err, ErrBadSignature) {
		t.Fatalf("moved: %v", err)
	}
	tampered := bytes.Clone(sealed)
	tampered[len(tampered)/2] ^= 1
	if _, _, err := OpenUpdate(ring, "ws-1", "doc-1", tampered); err == nil {
		t.Fatal("a changed update opened")
	}

	next := must(key.Rotate())
	defer next.Close()
	if e := must(next.Epoch()); e != 1 {
		t.Fatalf("epoch %d", e)
	}
	newer := must(SealUpdate(alice, next, "ws-1", "doc-1", []byte("after removal")))
	if _, _, err := OpenUpdate(ring, "ws-1", "doc-1", newer); !errors.Is(err, ErrNoKey) {
		t.Fatalf("removed member read the new epoch: %v", err)
	}

	items := must(Unbundle(sealed))
	if len(items) != 1 || !bytes.Equal(items[0], sealed) {
		t.Fatal("unbundle of one")
	}
	if _, err := Unbundle([]byte("junk")); !errors.Is(err, ErrMalformed) {
		t.Fatalf("junk bundle: %v", err)
	}
	if _, err := Unbundle(nil); err == nil {
		t.Fatal("empty bundle")
	}
}

func TestBadInputs(t *testing.T) {
	if _, err := NewScopeKey("", 0); !errors.Is(err, ErrMalformed) {
		t.Fatalf("empty scope: %v", err)
	}
	if _, err := NewScopeKey(string(make([]byte, MaxIDBytes+1)), 0); err == nil {
		t.Fatal("over-long scope")
	}
	if _, err := VerifyUpdate("\xff\xfe", "doc", []byte{1, 2, 3}); !errors.Is(err, ErrUTF8) {
		t.Fatalf("not UTF-8: %v", err)
	}
	if _, err := DeviceFromSecret([]byte("short")); !errors.Is(err, ErrMalformed) {
		t.Fatalf("short secret: %v", err)
	}
	if err := CheckClientMessage([]byte{0xff, 0xff}); !errors.Is(err, ErrMalformed) {
		t.Fatalf("bad message: %v", err)
	}
	if err := CheckServerMessage(nil); err == nil {
		t.Fatal("empty message")
	}
}

func TestClosedHandlesAreRefusedNotFreedTwice(t *testing.T) {
	d := must(NewDevice())
	d.Close()
	d.Close()
	if _, err := d.Public(); !errors.Is(err, ErrClosed) {
		t.Fatalf("used after close: %v", err)
	}
	k := must(NewScopeKey("s", 0))
	k.Close()
	if _, err := SealUpdate(must(NewDevice()), k, "w", "d", nil); !errors.Is(err, ErrClosed) {
		t.Fatalf("sealed with a closed key: %v", err)
	}
}

// Many goroutines read while keys are added and handles are closed: -race and the locks
// keep the C side from seeing a freed or changing keyring.
func TestConcurrentUse(t *testing.T) {
	author := must(NewDevice())
	defer author.Close()
	key := must(NewScopeKey("team", 0))
	defer key.Close()
	ring := must(NewKeyring())
	if err := ring.Insert(key); err != nil {
		t.Fatal(err)
	}
	sealed := must(SealUpdate(author, key, "ws", "doc", []byte("x")))

	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				_, update, err := OpenUpdate(ring, "ws", "doc", sealed)
				if err == nil && string(update) != "x" {
					t.Error("wrong update")
					return
				}
				if err != nil && !errors.Is(err, ErrClosed) {
					t.Error(err)
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			extra := must(NewScopeKey(fmt.Sprintf("other-%d", i), 0))
			defer extra.Close()
			if err := ring.Insert(extra); err != nil && !errors.Is(err, ErrClosed) {
				t.Error(err)
			}
		}()
	}
	go ring.Close()
	wg.Wait()
	ring.Close()
}
