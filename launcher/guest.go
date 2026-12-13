package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
)

//go:generate git -c core.autocrlf=false -C .. archive --format=tar.gz --output=launcher/agent.tar.gz HEAD -- build.mjs install package.json package-lock.json src tsconfig.json tsconfig.build.json web

//go:embed agent.tar.gz
var app []byte

type machine struct {
	home, dir string
	p         platform
	c         config
}

func (m machine) link() string { return fmt.Sprintf("http://127.0.0.1:%d", m.c.Port) }

var errGuest = errors.New("guest operation failed")

func (m machine) request(action string, timeout time.Duration) (string, error) {
	c, err := net.DialTimeout("unix", "agent.sock", 3*time.Second)
	if err != nil {
		return "", err
	}
	defer c.Close()
	return m.command(c, action, timeout)
}

func (m machine) command(c net.Conn, action string, timeout time.Duration) (string, error) {
	call := func(action string, timeout time.Duration) (string, error) {
		if err := c.SetDeadline(time.Now().Add(timeout)); err != nil {
			return "", err
		}
		var id [8]byte
		if _, err := rand.Read(id[:]); err != nil {
			return "", err
		}
		return m.exchange(c, action, fmt.Sprintf("%x", id))
	}
	result, err := call(action, timeout)
	if err != errGuest {
		return result, err
	}
	// Only a definitive guest failure permits a follow-up. Never replay a deployment.
	switch action {
	case "initial", "update", "hot", "start":
		logs, logErr := call("logs", 30*time.Second)
		if logErr == nil && strings.TrimSpace(logs) != "" {
			return "", fmt.Errorf("%w (%s)\n%s", err, action, strings.TrimSpace(logs))
		}
		return "", fmt.Errorf("%w (%s). Run agent logs before retrying", err, action)
	}
	return "", err
}

func (m machine) exchange(c io.ReadWriter, action, id string) (string, error) {
	// Commands have a fixed vocabulary. Only deployments include a tar archive.
	header := m.c.ID + " " + id + " " + action
	upload := false
	switch action {
	case "initial", "update", "hot":
		upload = true
		header += fmt.Sprintf(" %d %x", len(app), sha256.Sum256(app))
	case "start", "status", "stop", "logs":
	default:
		return "", errors.New("unknown guest command")
	}
	if _, e := fmt.Fprintln(c, header); e != nil {
		return "", e
	}
	var logs strings.Builder
	r := bufio.NewReader(io.LimitReader(c, 1<<20))
	for {
		line, e := r.ReadString('\n')
		if e != nil {
			return "", e
		}
		// A slow boot may leave replies from a previous, timed-out connection.
		body, match := strings.CutPrefix(line, id+" ")
		if !match {
			continue
		}
		if entry, ok := strings.CutPrefix(body, "LOG "); action == "logs" && ok {
			logs.WriteString(strings.Map(func(r rune) rune {
				if unicode.IsControl(r) && r != '\n' && r != '\t' {
					return -1
				}
				return r
			}, entry))
			continue
		}
		reply := strings.TrimSpace(body)
		if reply == "SEND" && upload {
			if _, e = io.Copy(c, bytes.NewReader(app)); e != nil {
				return "", e
			}
			upload = false
			continue
		}
		switch {
		case reply == "ERROR":
			return "", errGuest
		case action == "logs" && reply == "END":
			return logs.String(), nil
		case reply == "MISMATCH":
			return "", errors.New("incorrect VM instance ID")
		case reply == "INVALID":
			return "", errors.New("check Fedora Cloud 45, cloud-init, SELinux and data mount")
		case action == "status" && reply == "READY", action == "start" && (reply == "INITIAL" || reply == "OK"), action == "stop" && reply == "STOPPING", !upload && (action == "initial" || action == "update" || action == "hot") && reply == "OK":
			return reply, nil
		default:
			return "", fmt.Errorf("unexpected guest response to %s", action)
		}
	}
}

func (m machine) state() (bool, error) {
	// Never signal a PID. Request shutdown only over this VM's private socket.
	for _, name := range []string{"launch.pid", "qemu.pid"} {
		path := filepath.Join(m.dir, name)
		b, e := os.ReadFile(path)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return false, e
		}
		pid, e := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 32)
		if e != nil || pid < 2 {
			return false, fmt.Errorf("unconfirmed launch, check %s and qemu.log", path)
		}
		yes, e := alive(int(pid))
		if yes || e != nil {
			return yes, e
		}
	}
	return false, nil
}

func (m machine) launch() error {
	if e := checkPorts(m.c); e != nil {
		return e
	}
	log, e := os.OpenFile(filepath.Join(m.dir, "qemu.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	defer log.Close()
	marker := filepath.Join(m.dir, "launch.pid")
	if e = os.WriteFile(marker, []byte("starting"), 0600); e != nil {
		return e
	}
	cmd := exec.Command(m.p.qemu, args(m.dir, m.p, m.c)...)
	cmd.Dir = m.dir
	cmd.Stdout = log
	cmd.Stderr = log
	detach(cmd)
	if e = cmd.Start(); e != nil {
		os.Remove(marker)
		return e
	}
	stopped := make(chan error, 1)
	go func() { stopped <- cmd.Wait() }()
	if e = os.WriteFile(marker, []byte(strconv.Itoa(cmd.Process.Pid)), 0600); e != nil {
		return e
	}
	select {
	case <-stopped:
		return fmt.Errorf("QEMU exited. Check hardware acceleration and %s", log.Name())
	case <-time.After(500 * time.Millisecond):
		return nil
	}
}

func (m machine) ready() error {
	deadline := time.Now().Add(6 * time.Minute)
	var last error
	for time.Now().Before(deadline) {
		running, e := m.state()
		if e != nil {
			return e
		}
		if !running {
			return fmt.Errorf("QEMU exited. Inspect %s", filepath.Join(m.dir, "qemu.log"))
		}
		_, last = m.request("status", 15*time.Second)
		if last == nil {
			return nil
		}
		var ne net.Error
		if !errors.As(last, &ne) && !errors.Is(last, io.EOF) {
			return last
		}
		time.Sleep(2 * time.Second)
	}
	return fmt.Errorf("VM management timed out. Inspect console.log: %w", last)
}

func (m machine) install(mode string) error {
	fmt.Println("Installing Agent.")
	_, e := m.request(mode, 45*time.Minute)
	return e
}

func (m machine) web() bool {
	client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, e := client.Get(m.link() + "/api/session")
	if e != nil {
		return false
	}
	defer resp.Body.Close()
	mediaType, _, e := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if resp.StatusCode != http.StatusOK || e != nil || mediaType != "application/json" {
		return false
	}
	const maxSession = 4096
	var session struct{ CSRF string }
	body, e := io.ReadAll(io.LimitReader(resp.Body, maxSession+1))
	return e == nil && len(body) <= maxSession && json.Unmarshal(body, &session) == nil && session.CSRF != ""
}

func (m machine) start(mode string, open bool) error {
	running, e := m.state()
	if e != nil {
		return e
	}
	if !running {
		if e = m.launch(); e != nil {
			return e
		}
	}
	fmt.Println("Waiting for Fedora Cloud", m.c.Arch)
	if e = m.ready(); e != nil {
		return e
	}
	if mode == "" {
		result, e := m.request("start", 2*time.Minute)
		if e != nil {
			return e
		}
		if result == "INITIAL" {
			mode = "initial"
		}
	}
	if mode != "" {
		if e = m.install(mode); e != nil {
			return e
		}
	}
	deadline := time.Now().Add(2 * time.Minute)
	for !m.web() {
		if time.Now().After(deadline) {
			return errors.New("Agent did not become ready. Run agent logs")
		}
		time.Sleep(2 * time.Second)
	}
	fmt.Println(m.link())
	if open {
		if e = browse(m.link()); e != nil {
			fmt.Fprintln(os.Stderr, "Open the URL manually:", e)
		}
	}
	return nil
}

func (m machine) stop() error {
	running, e := m.state()
	if !running || e != nil {
		return e
	}
	_, e = m.request("stop", 20*time.Second)
	for end := time.Now().Add(90 * time.Second); time.Now().Before(end); {
		if running, err := m.state(); err != nil || !running {
			return err
		}
		time.Sleep(time.Second)
	}
	return fmt.Errorf("shutdown not confirmed. VM left intact (%v)", e)
}
