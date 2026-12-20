package gateway

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// OpenSSH's own client works with the gateway the way a teammate would use it by hand
// (`ssh -N -L`), pins its host key through known_hosts, and gets nothing else.
func TestWithTheOpenSSHClient(t *testing.T) {
	sshPath, err := exec.LookPath("ssh")
	if err != nil {
		if os.Getenv("SSHGATE_REQUIRE_SSHD") != "" {
			t.Fatal("ssh isn't installed")
		}
		t.Skip("ssh isn't installed")
	}
	tg := startGateway(t, Config{})
	_, private, _ := ed25519.GenerateKey(rand.Reader)
	signer, _ := ssh.NewSignerFromKey(private)
	tg.auth.addKey(t, "k1", "u1", signer.PublicKey(), true)

	dir := t.TempDir()
	block, err := ssh.MarshalPrivateKey(private, "")
	if err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(dir, "id_ed25519")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	host, port, _ := net.SplitHostPort(tg.addr)
	knownHosts := filepath.Join(dir, "known_hosts")
	line := fmt.Sprintf("[%s]:%s %s", host, port, ssh.MarshalAuthorizedKey(tg.hostKey))
	if err := os.WriteFile(knownHosts, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	base := []string{
		"-F", "/dev/null", "-i", keyFile, "-p", port,
		"-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
		"-o", "UserKnownHostsFile=" + knownHosts, "-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=5",
	}

	// A command isn't run.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, sshPath, append(base, "teammate@"+host, "id")...).CombinedOutput()
	if err == nil || strings.Contains(string(out), "uid=") {
		t.Fatalf("ssh ran a command: %v %s", err, out)
	}

	// A local forward to the workspace works.
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	local := l.Addr().String()
	l.Close()
	cmd := exec.CommandContext(ctx, sshPath, append(base,
		"-N", "-o", "ExitOnForwardFailure=yes", "-L", local+":"+Destination+":80", "teammate@"+host)...)
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	var body []byte
	deadline := time.Now().Add(10 * time.Second)
	for {
		res, err := (&http.Client{Timeout: 2 * time.Second}).Get("http://" + local + "/")
		if err == nil {
			body, _ = io.ReadAll(res.Body)
			res.Body.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("forward never worked: %v; ssh said: %s", err, stderr.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	if string(body) != "hello from workspace" {
		t.Fatalf("through ssh -L: %q", body)
	}

	// Pinned the wrong key: ssh refuses to go on.
	other := filepath.Join(dir, "other_known_hosts")
	_, otherPrivate, _ := ed25519.GenerateKey(rand.Reader)
	otherSigner, _ := ssh.NewSignerFromKey(otherPrivate)
	_ = os.WriteFile(other, []byte(fmt.Sprintf("[%s]:%s %s", host, port, ssh.MarshalAuthorizedKey(otherSigner.PublicKey()))), 0o600)
	wrong := append([]string{}, base...)
	for i, a := range wrong {
		if a == "UserKnownHostsFile="+knownHosts {
			wrong[i] = "UserKnownHostsFile=" + other
		}
	}
	out, err = exec.CommandContext(ctx, sshPath, append(wrong, "-N", "-o", "ExitOnForwardFailure=yes", "-L", local+":"+Destination+":80", "teammate@"+host)...).CombinedOutput()
	if err == nil || !strings.Contains(string(out), "HOST IDENTIFICATION HAS CHANGED") {
		t.Fatalf("ssh went on with the wrong host key: %v %s", err, out)
	}
}
