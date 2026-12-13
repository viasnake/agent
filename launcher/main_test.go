package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kdomanski/iso9660"
)

func fixture(t *testing.T) machine {
	t.Helper()
	h := t.TempDir()
	m := machine{h, filepath.Join(h, "vm"), platform{arch: "aarch64", accel: "hvf", machine: "virt", cpu: "host", code: "/test/code.fd"}, config{strings.Repeat("a", 32), "aarch64", 4, 8192, 8080}}
	must(t, os.Mkdir(m.dir, 0700))
	for _, n := range m.c.files() {
		must(t, os.WriteFile(filepath.Join(m.dir, n), []byte(n), 0600))
	}
	must(t, save(filepath.Join(m.dir, "config.json"), m.c))
	return m
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestVMForwardsOnlyTheSelectedLoopbackPortAndKeepsDiskPathsIntact(t *testing.T) {
	m := fixture(t)
	m.c.Port = 18081
	profiles := []platform{m.p, {arch: "x86_64", machine: "q35", accel: "whpx", cpu: "qemu64"}, {arch: "x86_64", machine: "q35", accel: "hvf", cpu: "host"}}
	for _, p := range profiles {
		argv := args("path,with spaces", p, m.c)
		var forwards []string
		for _, arg := range argv {
			if strings.Contains(arg, "hostfwd=") {
				forwards = append(forwards, arg)
			}
		}
		if len(forwards) != 1 || forwards[0] != "user,id=net0,hostfwd=tcp:127.0.0.1:18081-:8080" {
			t.Fatalf("unexpected forwarding for %s: %v", p.arch, forwards)
		}
		disk := filepath.Join("path,,with spaces", "data.qcow2")
		if !slices.Contains(argv, "if=none,id=data,format=qcow2,file="+disk) ||
			!slices.Contains(argv, "virtio-blk-pci,drive=data,serial=agentdata") {
			t.Fatalf("data disk missing or split across arguments: %q", argv)
		}
		firmware := slices.ContainsFunc(argv, func(arg string) bool {
			return strings.HasPrefix(arg, "if=pflash,")
		})
		if firmware != (p.arch == "aarch64") {
			t.Fatalf("wrong firmware for %s: %q", p.arch, argv)
		}
		accel := slices.Index(argv, "-accel")
		if accel < 0 || accel+1 >= len(argv) || argv[accel+1] != p.accel {
			t.Fatalf("invalid accelerator for %s: %q", p.arch, argv)
		}
	}
}

func TestRejectInvalid(t *testing.T) {
	m := fixture(t)
	for _, port := range []int{1024, 2999, 4000, 65535} {
		c := m.c
		c.Port = port
		must(t, c.validate(m.p.arch))
	}
	for _, port := range []int{1023, 3000, 3999, 65536} {
		c := m.c
		c.Port = port
		if c.validate(m.p.arch) == nil {
			t.Fatalf("invalid port %d", port)
		}
	}
	c := m.c
	c.ID = "a;exit"
	if c.validate(m.p.arch) == nil {
		t.Fatal("invalid ID")
	}
	if _, e := readVM(m.dir, "x86_64"); e == nil {
		t.Fatal("wrong architecture accepted")
	}
}

func TestInvalidCommandsFailBeforeHostSetup(t *testing.T) {
	home := t.TempDir()
	for _, key := range []string{"HOME", "XDG_CONFIG_HOME", "LOCALAPPDATA"} {
		t.Setenv(key, home)
	}
	_, unsupported := host()
	for _, s := range []string{"destroy", "destroy --yes ignored", "unknown", "update --invalid", "restore"} {
		err := run(strings.Fields(s))
		if err == nil || unsupported != nil && err.Error() == unsupported.Error() {
			t.Errorf("%q reached host setup: %v", s, err)
		}
	}
	entries, err := os.ReadDir(home)
	must(t, err)
	if len(entries) != 0 {
		t.Errorf("invalid commands created files: %v", entries)
	}
}

func TestSeed(t *testing.T) {
	h := t.TempDir()

	c := fixture(t).c
	c.Port = 18081
	must(t, seed(h, c))
	f, e := os.Open(filepath.Join(h, "seed.iso"))
	must(t, e)
	defer f.Close()
	iso, e := iso9660.OpenImage(f)
	must(t, e)
	label, e := iso.Label()
	must(t, e)
	if strings.ToLower(strings.TrimSpace(label)) != "cidata" {
		t.Fatal(label)
	}
	root, e := iso.RootDir()
	must(t, e)
	items, e := root.GetChildren()
	must(t, e)
	contents := map[string]string{}
	for _, item := range items {
		b, e := io.ReadAll(item.Reader())
		must(t, e)
		contents[item.Name()] = string(b)
	}
	disk := emptyDisk(c.ID)
	marker := strings.TrimRight(string(disk[1024:]), "\x00")
	if marker != "agent-empty-"+c.ID || !strings.Contains(contents["user-data"], marker) {
		t.Fatal("guest initialization does not recognize the new data disk")
	}
	if !strings.Contains(contents["meta-data"], "instance-id: "+c.ID+"\n") ||
		!strings.Contains(contents["user-data"], fmt.Sprintf("ui=%d\n", c.Port)) {
		t.Fatal("seed and VM disagree on instance identity or forwarded port")
	}
	path := filepath.Join(h, "seed.iso")
	before, err := os.ReadFile(path)
	must(t, err)
	c.ID = strings.Repeat("b", 32)
	if seed(h, c) == nil {
		t.Fatal("existing seed replaced")
	}
	after, err := os.ReadFile(path)
	must(t, err)
	if !bytes.Equal(before, after) {
		t.Fatal("failed seed creation damaged the previous ISO")
	}
}

type controlStream struct {
	io.Reader
	io.Writer
}

func TestControl(t *testing.T) {
	m := fixture(t)
	const id = "12ab34cd56ef7890"
	for _, tc := range []struct {
		name, action, replies, want string
		sent                        bool
	}{
		{"first start", "start", "INITIAL\n", "INITIAL", false},
		{"running", "start", "OK\n", "OK", false},
		{"shutdown", "stop", "STOPPING\n", "STOPPING", false},
		{"ready", "status", "READY\n", "READY", false},
		{"logs", "logs", "LOG first line\nLOG second line\nEND\n", "first line\nsecond line\n", false},
		{"provision", "initial", "SEND\nOK\n", "OK", true},
		{"hot update", "hot", "SEND\nOK\n", "OK", true},
		{"update failed", "update", "SEND\nERROR\n", "", true},
		{"early acknowledgement", "initial", "OK\n", "", false},
		{"duplicate upload request", "update", "SEND\nSEND\nOK\n", "", true},
		{"truncated acknowledgement", "hot", "SEND\nOK", "", true},
		{"wrong instance", "start", "MISMATCH\n", "", false},
		{"invalid guest", "status", "INVALID\n", "", false},
		{"unexpected upload request", "stop", "SEND\n", "", false},
		{"wrong command reply", "stop", "READY\n", "", false},
		{"unknown command", "unknown", "OK\n", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var request bytes.Buffer
			replies := "deadbeefdeadbeef SEND\ndeadbeefdeadbeef READY\n"
			for line := range strings.SplitAfterSeq(tc.replies, "\n") {
				if line != "" {
					replies += id + " " + line
				}
			}
			got, err := m.exchange(controlStream{strings.NewReader(replies), &request}, tc.action, id)
			if got != tc.want || (err == nil) != (tc.want != "") {
				t.Fatalf("got %q, %v, want %q", got, err, tc.want)
			}
			header := m.c.ID + " " + id + " " + tc.action
			switch tc.action {
			case "initial", "update", "hot":
				header += fmt.Sprintf(" %d %x", len(app), sha256.Sum256(app))
			case "unknown":
				if request.Len() != 0 {
					t.Fatal("unknown command reached the guest")
				}
				return
			}
			line, e := request.ReadString('\n')
			if e != nil || line != header+"\n" {
				t.Fatalf("invalid request header %q", line)
			}
			if tc.sent && !bytes.Equal(request.Bytes(), app) || !tc.sent && request.Len() != 0 {
				t.Fatalf("unexpected archive payload (%d bytes)", request.Len())
			}
		})
	}
}

func TestFailedInstallReadsLogsWithoutReplayingUpload(t *testing.T) {
	m := fixture(t)
	host, guest := net.Pipe()
	defer guest.Close()
	must(t, guest.SetDeadline(time.Now().Add(5*time.Second)))
	done := make(chan error, 1)
	go func() {
		defer host.Close()
		_, err := m.command(host, "initial", 5*time.Second)
		done <- err
	}()
	reader := bufio.NewReader(guest)
	request := func(action string) string {
		t.Helper()
		line, err := reader.ReadString('\n')
		must(t, err)
		fields := strings.Fields(line)
		if len(fields) < 3 || fields[0] != m.c.ID || fields[2] != action {
			t.Fatalf("expected %s, got %q", action, line)
		}
		return fields[1]
	}
	id := request("initial")
	fmt.Fprintln(guest, id, "SEND")
	_, err := io.CopyN(io.Discard, reader, int64(len(app)))
	must(t, err)
	fmt.Fprintln(guest, id, "ERROR")
	logID := request("logs")
	fmt.Fprintln(guest, id, "LOG stale")
	fmt.Fprintln(guest, logID, "LOG nft: invalid\x1b rule")
	fmt.Fprintln(guest, logID, "END")
	err = <-done
	if !errors.Is(err, errGuest) || !strings.Contains(err.Error(), "nft: invalid rule") || strings.Contains(err.Error(), "stale") {
		t.Fatalf("wrong installation error: %v", err)
	}
}

func TestLifecycleProtection(t *testing.T) {
	m := fixture(t)
	pid := filepath.Join(m.dir, "launch.pid")
	for _, value := range []string{"starting", "0", strconv.Itoa(os.Getpid())} {
		must(t, os.WriteFile(pid, []byte(value), 0600))
		if m.destroy() == nil || m.backup() == nil {
			t.Fatal("active or indeterminate VM allowed")
		}
	}
	must(t, os.Remove(pid))
	unknown := filepath.Join(m.dir, "unknown")
	must(t, os.WriteFile(unknown, []byte("untouched"), 0600))
	if m.destroy() == nil || !regular(unknown) {
		t.Fatal("unknown file was not protected")
	}
	if runtime.GOOS != "windows" {
		key := filepath.Join(m.dir, "seed.iso")
		must(t, os.Remove(key))
		must(t, os.Symlink(unknown, key))
		if _, e := readVM(m.dir, m.p.arch); e == nil {
			t.Fatal("symlink accepted")
		}
	}
}

func TestRestore(t *testing.T) {
	m := fixture(t)

	must(t, m.backup())
	must(t, os.WriteFile(filepath.Join(m.dir, "data.qcow2"), []byte("later edits"), 0600))
	paths, e := filepath.Glob(filepath.Join(m.home, "backup-*"))
	must(t, e)
	if len(paths) != 1 {
		t.Fatal(paths)
	}
	name := filepath.Base(paths[0])
	if m.restore(name) == nil {
		t.Fatal("overwrite allowed")
	}
	must(t, m.destroy())
	if m.restore("../"+name) == nil {
		t.Fatal("traversal")
	}
	other := m
	other.p.arch = "x86_64"
	if other.restore(name) == nil {
		t.Fatal("restored backup on a different architecture")
	}
	must(t, m.restore(name))
	restored, e := readVM(m.dir, m.p.arch)
	must(t, e)
	if restored != m.c {
		t.Fatalf("restored config = %+v, want %+v", restored, m.c)
	}
	for _, file := range []string{"seed.iso", "system.qcow2", "data.qcow2", "vars.fd"} {
		data, err := os.ReadFile(filepath.Join(m.dir, file))
		must(t, err)
		if string(data) != file {
			t.Errorf("restored %s has unexpected contents", file)
		}
	}
	must(t, m.destroy())
	must(t, os.WriteFile(filepath.Join(paths[0], "data.qcow2"), []byte("wrong"), 0600))
	if m.restore(name) == nil {
		t.Fatal("corrupt backup accepted")
	}
	if _, e = os.Lstat(m.dir); !os.IsNotExist(e) {
		t.Fatal("partial VM published")
	}
}

func TestLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lock")
	f, e := os.Create(path)
	must(t, e)
	defer f.Close()
	must(t, lock(f))
	g, e := os.OpenFile(path, os.O_RDWR, 0600)
	must(t, e)
	defer g.Close()
	if lock(g) == nil {
		t.Fatal("concurrent mutation allowed")
	}
}

func TestCorruptCache(t *testing.T) {
	h := t.TempDir()
	name := filepath.Join(h, "Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2")
	must(t, os.WriteFile(name, []byte("corrupt"), 0600))
	if _, e := image(h, "x86_64"); e == nil || !regular(name) {
		t.Fatal("bad cache altered or accepted")
	}
}

func TestWebReadiness(t *testing.T) {
	m := fixture(t)
	const session = `{"csrf":"session-token"}`
	for _, tc := range []struct {
		name              string
		status            int
		contentType, body string
		ready             bool
	}{
		{"session", 200, "application/json; charset=utf-8", session, true},
		{"missing CSRF", 200, "application/json", "{}", false},
		{"empty CSRF", 200, "application/json", `{"csrf":""}`, false},
		{"invalid JSON", 200, "application/json", session + "!", false},
		{"oversized response", 200, "application/json", session + strings.Repeat(" ", 4096), false},
		{"wrong media type", 200, "application/jsonp", session, false},
		{"unavailable", 503, "application/json", session, false},
		{"redirect", 302, "application/json", session, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" || r.URL.Path != "/api/session" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				if tc.status == 302 {
					w.Header().Set("Location", "/redirected")
				}
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			m.c.Port = server.Listener.Addr().(*net.TCPAddr).Port
			if got := m.web(); got != tc.ready {
				t.Errorf("ready = %t, want %t", got, tc.ready)
			}
		})
	}
}

func TestOccupiedPort(t *testing.T) {
	m := fixture(t)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer l.Close()
	m.c.Port = l.Addr().(*net.TCPAddr).Port
	if checkPorts(m.c) == nil {
		t.Fatal("accepted occupied port")
	}
}

func TestBundle(t *testing.T) {
	z, e := gzip.NewReader(bytes.NewReader(app))
	must(t, e)
	defer z.Close()
	tr := tar.NewReader(z)
	want := map[string]bool{
		"install/install.sh": true, "install/install.py": true, "install/policy/agent.sudoers": true,
		"src/execution/terminal-pty.py": true, "package-lock.json": true, "package.json": true,
		"build.mjs": true, "tsconfig.json": true, "tsconfig.build.json": true,
		"src/main.ts": true, "web/app.tsx": true,
	}
	for {
		f, e := tr.Next()
		if e == io.EOF {
			break
		}
		must(t, e)
		if f.Typeflag == tar.TypeXGlobalHeader {
			continue // git archive records the commit in a global PAX header.
		}
		root, _, nested := strings.Cut(f.Name, "/")
		allowed := want[f.Name] || nested && (root == "install" || root == "src" || root == "web")
		if !allowed || !filepath.IsLocal(f.Name) || (f.Typeflag != tar.TypeReg && f.Typeflag != tar.TypeDir) {
			t.Fatalf("unexpected archive entry %q", f.Name)
		}
		delete(want, f.Name)
	}
	if len(want) > 0 {
		t.Fatal(want)
	}
}
