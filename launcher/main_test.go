package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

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

func TestProfiles(t *testing.T) {
	m := fixture(t)
	m.c.Port = 18081
	profiles := []platform{m.p, {arch: "x86_64", machine: "q35", accel: "whpx", cpu: "qemu64"}, {arch: "x86_64", machine: "q35", accel: "hvf", cpu: "host"}}
	for _, p := range profiles {
		line := strings.Join(args("path,with spaces", p, m.c), " ")
		for _, wanted := range []string{"-accel " + p.accel, "-machine " + p.machine, "-cpu " + p.cpu, "path,,with spaces", "serial=agentdata", "path=agent.sock,server=on,wait=off", "org.viasnake.agent", "-netdev user,id=net0,hostfwd=tcp:127.0.0.1:18081-:8080"} {
			if !strings.Contains(line, wanted) {
				t.Fatalf("%s missing: %s", wanted, line)
			}
		}
		if strings.Contains(line, "pflash") != (p.arch == "aarch64") || strings.Contains(line, "tcg") || strings.Count(line, "hostfwd=") != 1 {
			t.Fatal(line)
		}
	}
}

func TestRejectInvalid(t *testing.T) {
	m := fixture(t)
	for _, port := range []int{0, 3000, 3999, 65536} {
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
	for _, s := range []string{"destroy", "destroy --yes ignored", "unknown", "update --invalid", "restore"} {
		if run(strings.Fields(s)) == nil {
			t.Fatal(s)
		}
	}
}

func TestSeed(t *testing.T) {
	h := t.TempDir()

	must(t, seed(h, config{ID: "test-id", Port: 8081}))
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
	for _, s := range []string{"mask --now sshd.service", "ui=8081", "org.viasnake.agent", "agent-vm.service", "WantedBy=cloud-init.target", "ssh_pwauth: false", "/dev/disk/by-id/virtio-agentdata", "/srv/agent-data", "agent-empty-test-id", "blkid -p", "wipefs --no-act"} {
		if !strings.Contains(contents["user-data"], s) {
			t.Fatal(s, contents)
		}
	}
	if !strings.Contains(contents["meta-data"], "instance-id: test-id") {
		t.Fatal(contents)
	}
	if seed(h, config{ID: "new-id", Port: 8081}) == nil {
		t.Fatal("existing seed replaced")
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
		{"logs", "logs", "END\n", "END", false},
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
		"install/install.sh": true, "install/install.py": true, "install/agent.sudoers": true,
		"install/terminal-pty.py": true, "package-lock.json": true, "package.json": true,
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

func TestDiskMarker(t *testing.T) {
	c := fixture(t).c
	want := []byte("agent-empty-" + c.ID)
	b := emptyDisk(c.ID)
	if len(b)%512 != 0 || !bytes.Equal(b[1024:1024+len(want)], want) {
		t.Fatal("wrong fresh disk marker")
	}
	// The ext4 superblock overwrites the marker. An old disk is never blank.
	if bytes.HasPrefix(b[1024:], []byte("agent-empty-"+strings.Repeat("b", 32))) {
		t.Fatal("marker matches another VM")
	}
}
