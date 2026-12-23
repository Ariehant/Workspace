package gateway

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/rsa"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/ssh"
)

const maxHostKeyBytes = 64 << 10

// LoadOrCreateHostKey returns the gateway's ed25519 host key from path. The first time, it
// makes one and writes it in OpenSSH's format, readable by this user only (0600, in a 0700
// folder). A key file anyone else can read or write is refused, as sshd's StrictModes would,
// and so is any key that isn't ed25519.
func LoadOrCreateHostKey(path string) (ssh.Signer, error) {
	if err := createHostKey(path); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("host key: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("host key: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("host key %s: not a regular file", path)
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("host key %s: others may read it (mode %#o); chmod 600 it", path, info.Mode().Perm())
	}
	data, err := io.ReadAll(io.LimitReader(f, maxHostKeyBytes+1))
	if err != nil {
		return nil, fmt.Errorf("host key: %w", err)
	}
	if len(data) > maxHostKeyBytes {
		return nil, fmt.Errorf("host key %s: too big", path)
	}
	signer, err := ssh.ParsePrivateKey(data)
	if err != nil {
		return nil, fmt.Errorf("host key %s: %w", path, err)
	}
	if signer.PublicKey().Type() != ssh.KeyAlgoED25519 {
		return nil, fmt.Errorf("host key %s: %s, not ed25519", path, signer.PublicKey().Type())
	}
	return signer, nil
}

func createHostKey(path string) error {
	if _, err := os.Lstat(path); err == nil {
		return nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("host key: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("host key: %w", err)
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return fmt.Errorf("host key: %w", err)
	}
	block, err := ssh.MarshalPrivateKey(private, "workspace-gateway")
	if err != nil {
		return fmt.Errorf("host key: %w", err)
	}
	// O_EXCL: another process making it at the same moment wins, and we read theirs.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, fs.ErrExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("host key: %w", err)
	}
	_, werr := f.Write(pem.EncodeToMemory(block))
	serr := f.Sync()
	cerr := f.Close()
	if err := errors.Join(werr, serr, cerr); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("host key: %w", err)
	}
	return nil
}

// Fingerprint is a public key's SHA-256 fingerprint as `ssh-keygen -l` prints it
// (`SHA256:` and unpadded base64), the form invite codes carry.
func Fingerprint(key ssh.PublicKey) string { return ssh.FingerprintSHA256(key) }

// Key types the gateway takes for people's keys.
var keyTypes = map[string]bool{
	ssh.KeyAlgoED25519:  true,
	ssh.KeyAlgoECDSA256: true,
	ssh.KeyAlgoECDSA384: true,
	ssh.KeyAlgoRSA:      true,
}

// MinRSABits is the smallest RSA key taken.
const MinRSABits = 2048

// acceptableKey says whether a public key is a type and size the gateway takes.
func acceptableKey(key ssh.PublicKey) bool {
	if !keyTypes[key.Type()] {
		return false
	}
	if key.Type() == ssh.KeyAlgoRSA {
		crypto, ok := key.(ssh.CryptoPublicKey)
		if !ok {
			return false
		}
		rsaKey, ok := crypto.CryptoPublicKey().(*rsa.PublicKey)
		if !ok || rsaKey.N.BitLen() < MinRSABits {
			return false
		}
	}
	return true
}

// ReadPublicKey reads a public key given as `ssh-ed25519 AAAA… [comment]`: its one-line form
// without the comment, and its fingerprint. Types other than ed25519, ECDSA P-256/P-384 and
// RSA of at least 2048 bits are refused, as are options and certificates.
func ReadPublicKey(text string) (line, fingerprint string, err error) {
	text = strings.TrimSpace(text)
	if strings.ContainsAny(text, "\r\n") {
		return "", "", errors.New("one key, on one line")
	}
	key, _, options, rest, err := ssh.ParseAuthorizedKey([]byte(text))
	if err != nil {
		return "", "", err
	}
	if len(options) > 0 || len(rest) > 0 {
		return "", "", errors.New("a bare public key, without options")
	}
	if !acceptableKey(key) {
		return "", "", fmt.Errorf("%s keys aren't taken (ed25519, ECDSA, or RSA of %d bits or more)", key.Type(), MinRSABits)
	}
	return strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))), Fingerprint(key), nil
}
