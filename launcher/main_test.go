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
	profiles := []platform{m.p, {arch: "x86_64", machine: "q35", accel: "whpx", cpu: "qemu64"}, {arch: "x86_64", machine: "q35", accel: "hvf", cpu: "host"}}
	for _, p := range profiles {
		line := strings.Join(args("path,with spaces", p, m.c), " ")
		for _, wanted := range []string{"-accel " + p.accel, "-machine " + p.machine, "-cpu " + p.cpu, "path,,with spaces", "serial=agentdata", "path=agent.sock,server=on,wait=off", "org.viasnake.agent", "127.0.0.1:8080-:8080"} {
			if !strings.Contains(line, wanted) {
				t.Fatalf("%s missing: %s", wanted, line)
			}
		}
		if strings.Contains(line, "pflash") != (p.arch == "aarch64") || strings.Contains(line, "tcg") || strings.Count(line, "hostfwd=") != 1 || strings.Contains(line, "-:22") {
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
	for _, tt := range []struct {
		cmd, response string
		ok, upload    bool
	}{
		{"start", "INITIAL", true, false}, {"start", "OK", true, false},
		{"stop", "STOPPING", true, false}, {"status", "READY", true, false},
		{"initial", "SEND\nOK", true, true}, {"hot", "SEND\nOK", true, true},
		{"update", "SEND\nERROR", false, true}, {"initial", "OK", false, false},
		{"start", "MISMATCH", false, false}, {"status", "INVALID", false, false},
		{"stop", "SEND", false, false}, {"ssh", "OK", false, false},
	} {
		var b bytes.Buffer
		const token = "12ab34cd56ef7890"
		responses := "deadbeefdeadbeef READY\n" + token + " " + strings.ReplaceAll(tt.response, "\n", "\n"+token+" ") + "\n"
		_, e := m.exchange(controlStream{strings.NewReader(responses), &b}, tt.cmd, token)
		if (e == nil) != tt.ok {
			t.Fatal(tt, e)
		}
		if tt.upload {
			header := fmt.Sprintf("%s %s %s %d %x\n", m.c.ID, token, tt.cmd, len(app), sha256.Sum256(app))
			if !bytes.Equal(b.Bytes(), append([]byte(header), app...)) {
				t.Fatal("bad archive frame")
			}
		} else if bytes.Contains(b.Bytes(), app) {
			t.Fatal("unexpected payload")
		}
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
	must(t, m.restore(name))
	if _, e = readVM(m.dir, m.p.arch); e != nil {
		t.Fatal(e)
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

func TestWebAndPort(t *testing.T) {
	m := fixture(t)
	for _, code := range []int{200, 302, 500} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/session" {
				t.Error(r.URL.Path)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			fmt.Fprintln(w, "{}")
		}))
		m.c.Port = s.Listener.Addr().(*net.TCPAddr).Port
		if checkPorts(m.c) == nil || m.web() != (code == 200) {
			t.Error("bad readiness", code)
		}
		s.Close()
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
