// Command sshgate runs the SSH gateway, and the VPS relay when one is set up, as its own
// unprivileged process beside the Workspace server. It asks the server about keys and invites
// through a Unix socket (package authz) and closes connections when the server says access
// ended.
//
//	sshgate --listen :2222 --host-key /var/lib/workspace/ssh_host_ed25519 \
//	        --upstream 127.0.0.1:3000 --auth-socket /run/workspace/sshgate.sock < secret.hex
//
// The shared secret (64 hex digits) comes on the first line of stdin, so it's in no command
// line or environment. With --log-json it logs one JSON object per line, which is how the
// Workspace server reads its state (the address it listens on, the relay). With --relay-host it also keeps the reverse forward on a VPS
// (--relay-user, --relay-key, --relay-fingerprint, --relay-remote-port).
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"syscall"

	"golang.org/x/crypto/ssh"

	"workspace/sshgate/authz"
	"workspace/sshgate/gateway"
	"workspace/sshgate/relay"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "sshgate:", err)
		os.Exit(1)
	}
}

func run() error {
	var (
		listen      = flag.String("listen", "", "address to listen on for teammates (empty: relay only)")
		hostKeyPath = flag.String("host-key", "", "the host key file (made the first time, 0600)")
		upstream    = flag.String("upstream", "", "the server's HTTP address, a loopback IP:port")
		socket      = flag.String("auth-socket", "", "the server's Unix socket for keys, invites and revocations")
		allowRoot   = flag.Bool("allow-root", false, "run even as root (not advised)")
		logJSON     = flag.Bool("log-json", false, "log JSON lines (for the Workspace server, which reads them)")

		relayHost        = flag.String("relay-host", "", "the VPS to relay through")
		relayPort        = flag.Int("relay-port", 22, "the VPS's SSH port")
		relayUser        = flag.String("relay-user", "", "the user on the VPS")
		relayKeyPath     = flag.String("relay-key", "", "the relay key's private key file (0600)")
		relayFingerprint = flag.String("relay-fingerprint", "", "the VPS's host key fingerprint (SHA256:…)")
		relayRemotePort  = flag.Int("relay-remote-port", 0, "the port the VPS listens on for teammates, on its loopback")
	)
	flag.Parse()
	var handler slog.Handler = slog.NewTextHandler(os.Stderr, nil)
	if *logJSON {
		handler = slog.NewJSONHandler(os.Stderr, nil)
	}
	log := slog.New(handler)

	if os.Geteuid() == 0 && !*allowRoot {
		return errors.New("run it as an unprivileged user (it needs no privileges; --allow-root to insist)")
	}
	if *hostKeyPath == "" || *upstream == "" || *socket == "" {
		return errors.New("--host-key, --upstream and --auth-socket are needed")
	}
	if *listen == "" && *relayHost == "" {
		return errors.New("--listen, --relay-host or both")
	}
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && line == "" {
		return errors.New("the shared secret goes on the first line of stdin")
	}
	secret, err := authz.ParseSecret(line)
	if err != nil {
		return err
	}
	auth, err := authz.New(*socket, secret)
	clear(secret)
	if err != nil {
		return err
	}

	hostKey, err := gateway.LoadOrCreateHostKey(*hostKeyPath)
	if err != nil {
		return err
	}
	g, err := gateway.New(gateway.Config{HostKey: hostKey, Upstream: *upstream, Auth: auth, Log: log})
	if err != nil {
		return err
	}
	defer g.Close()
	log.Info("ssh gateway ready", "fingerprint", g.Fingerprint())

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go auth.Events(ctx, g.Revoke, g.CheckAll)

	if *listen != "" {
		l, err := net.Listen("tcp", *listen)
		if err != nil {
			return err
		}
		go func() {
			if err := g.Serve(l); err != nil {
				log.Error("ssh gateway stopped listening", "err", err)
				stop()
			}
		}()
		log.Info("ssh gateway listening", "addr", l.Addr().String())
	}

	if *relayHost != "" {
		keyData, err := readPrivate(*relayKeyPath)
		if err != nil {
			return err
		}
		key, err := ssh.ParsePrivateKey(keyData)
		clear(keyData)
		if err != nil {
			return fmt.Errorf("relay key: %w", err)
		}
		r, err := relay.New(relay.Config{
			Host: *relayHost, Port: *relayPort, User: *relayUser, Key: key,
			Fingerprint: *relayFingerprint, RemotePort: *relayRemotePort, Log: log,
			OnConn: func(c net.Conn) { g.ServeConn(c, gateway.RelayAddress) },
		})
		if err != nil {
			return err
		}
		go r.Run(ctx)
	}

	<-ctx.Done()
	log.Info("ssh gateway stopping")
	return nil
}

// readPrivate reads a private key file only this user can read.
func readPrivate(path string) ([]byte, error) {
	if path == "" {
		return nil, errors.New("--relay-key is needed with --relay-host")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("%s: others may read it (mode %#o); chmod 600 it", path, info.Mode().Perm())
	}
	return os.ReadFile(path)
}
