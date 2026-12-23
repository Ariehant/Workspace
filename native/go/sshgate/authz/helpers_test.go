package authz

import (
	"bytes"
	"encoding/hex"
	"io"
)

func bytesReader(b []byte) io.Reader { return bytes.NewReader(b) }

func hexMac(secret []byte, label string, parts ...string) string {
	raw := make([][]byte, len(parts))
	for i, p := range parts {
		raw[i] = []byte(p)
	}
	return hex.EncodeToString(mac(secret, label, raw...))
}
