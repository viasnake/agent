package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type config struct {
	ID                    string
	Arch                  string
	CPUs, MemoryMiB, Port int
}

type platform struct {
	arch, machine, accel, cpu, qemu, img, code, vars string
}

const controlSocket = "socket,id=ops,path=agent.sock,server=on,wait=off"

var images = map[string]string{
	"x86_64":  "50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0",
	"aarch64": "1632acc8bc14d45b6c9596a0acc71b070d3748d1abdcf1a519be5c983bb0286c",
}

func host() (platform, error) {
	var p platform
	p.arch = "x86_64"
	p.machine = "q35"
	p.cpu = "host"
	switch runtime.GOOS {
	case "windows":
		if runtime.GOARCH != "amd64" || os.Getenv("PROCESSOR_ARCHITECTURE") == "ARM64" || os.Getenv("PROCESSOR_ARCHITEW6432") == "ARM64" {
			return p, errors.New("Windows x86-64 required")
		}
		p.accel = "whpx"
		p.cpu = "qemu64"
	case "darwin":
		p.accel = "hvf"
		v, _ := exec.Command("/usr/sbin/sysctl", "-n", "hw.optional.arm64").Output()
		if runtime.GOARCH == "arm64" || strings.TrimSpace(string(v)) == "1" {
			p.arch = "aarch64"
			p.machine = "virt"
		}
	default:
		return p, errors.New("supported hosts: Windows x86-64 and macOS")
	}
	var err error
	p.qemu, err = exec.LookPath("qemu-system-" + p.arch)
	if err != nil {
		return p, err
	}
	p.img, err = exec.LookPath("qemu-img")
	if err != nil {
		return p, err
	}
	if p.arch == "aarch64" {
		path, err := filepath.EvalSymlinks(p.qemu)
		if err != nil {
			return p, err
		}
		for _, bin := range []string{filepath.Dir(path), filepath.Dir(p.qemu)} {
			for _, share := range []string{"../share/qemu", "share/qemu", "share", "."} {
				code := filepath.Join(bin, share, "edk2-aarch64-code.fd")
				vars := filepath.Join(bin, share, "edk2-arm-vars.fd")
				if regular(code) && regular(vars) {
					p.code = code
					p.vars = vars
					return p, nil
				}
			}
		}
		return p, errors.New("QEMU ARM UEFI firmware missing (edk2-aarch64-code.fd, edk2-arm-vars.fd)")
	}
	return p, nil
}

// Test the accelerator with a paused, diskless VM. A compiled-in accelerator
// can still be unavailable because of firmware, OS features or permissions.
func (p platform) probe() error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	dir, err := os.MkdirTemp("", "agent-probe-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	cmd := exec.CommandContext(ctx, p.qemu, "-machine", p.machine, "-accel", p.accel, "-cpu", p.cpu,
		"-S", "-nodefaults", "-display", "none", "-serial", "none", "-monitor", "none", "-qmp", "stdio",
		"-chardev", controlSocket)
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader("{\"execute\":\"qmp_capabilities\"}\n{\"execute\":\"quit\"}\n")
	msg, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return fmt.Errorf("QEMU %s probe timed out", p.accel)
	}
	if err != nil || !strings.Contains(string(msg), `"QMP"`) || strings.Contains(string(msg), `"error"`) {
		return fmt.Errorf("QEMU could not initialize %s or a local control socket: %s", p.accel, strings.TrimSpace(string(msg)))
	}
	return nil
}

func (c config) validate(arch string) error {
	if _, ok := images[c.Arch]; !ok || c.Arch != arch {
		return errors.New("wrong VM architecture")
	}
	if len(c.ID) != 32 || strings.Trim(c.ID, "0123456789abcdef") != "" {
		return errors.New("invalid instance ID")
	}
	if c.Port < 1024 || c.Port > 65535 || c.Port >= 3000 && c.Port < 4000 {
		return errors.New("choose a port 1024–65535, excluding 3000–3999")
	}
	if c.CPUs < 1 || c.CPUs > 64 || c.MemoryMiB < 2048 || c.MemoryMiB > 262144 {
		return errors.New("choose 1–64 CPUs and 2048–262144 MiB")
	}
	return nil
}

func regular(path string) bool { s, e := os.Lstat(path); return e == nil && s.Mode().IsRegular() }

func digest(path string) (string, error) {
	f, e := os.Open(path)
	if e != nil {
		return "", e
	}
	defer f.Close()
	h := sha256.New()
	_, e = io.Copy(h, f)
	return fmt.Sprintf("%x", h.Sum(nil)), e
}

func copyFile(src, dst string) error {
	in, e := os.Open(src)
	if e != nil {
		return e
	}
	defer in.Close()
	out, e := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return e
	}
	_, e = io.Copy(out, in)
	return errors.Join(e, out.Sync(), out.Close())
}

func save(path string, v any) error {
	b, e := json.MarshalIndent(v, "", "  ")
	if e != nil {
		return e
	}
	return os.WriteFile(path, append(b, '\n'), 0600)
}

func image(home, arch string) (string, error) {
	name := "Fedora-Cloud-Base-Generic-45-1.4." + arch + ".qcow2"
	path := filepath.Join(home, name)
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		if regular(path) {
			if hash, e := digest(path); e == nil && hash == images[arch] {
				return path, nil
			}
		}
		return "", fmt.Errorf("invalid cached image, review %s", path)
	}
	fmt.Println("Downloading", name)
	client := http.Client{Timeout: 30 * time.Minute, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if r.URL.Scheme != "https" || len(via) > 6 {
			return errors.New("invalid image redirect")
		}
		return nil
	}}
	res, e := client.Get("https://dl.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/" + arch + "/images/" + name)
	if e != nil {
		return "", e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", errors.New(res.Status)
	}
	f, e := os.CreateTemp(home, "image-")
	if e != nil {
		return "", e
	}
	defer os.Remove(f.Name())
	h := sha256.New()
	_, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(res.Body, 1<<30))
	if e = errors.Join(err, f.Sync(), f.Close()); e != nil {
		return "", e
	}
	if fmt.Sprintf("%x", h.Sum(nil)) != images[arch] {
		return "", errors.New("Fedora SHA-256 mismatch")
	}
	return path, os.Rename(f.Name(), path)
}

func emptyDisk(id string) []byte {
	header := make([]byte, 1536)
	copy(header[1024:], "agent-empty-"+id)
	return header
}

func create(home string, p platform, c config) error {
	vm := filepath.Join(home, "vm")
	if _, e := os.Lstat(vm); !errors.Is(e, os.ErrNotExist) {
		return errors.New("VM already exists. Run agent start")
	}
	id := make([]byte, 16)
	if _, e := rand.Read(id); e != nil {
		return e
	}
	c.ID = fmt.Sprintf("%x", id)
	c.Arch = p.arch
	if e := c.validate(p.arch); e != nil {
		return e
	}
	if e := checkPorts(c); e != nil {
		return e
	}
	if e := p.probe(); e != nil {
		return e
	}
	base, e := image(home, p.arch)
	if e != nil {
		return e
	}
	stage, e := os.MkdirTemp(home, "init-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(stage)
	system := filepath.Join(stage, "system.qcow2")
	data := filepath.Join(stage, "data.qcow2")
	raw := filepath.Join(stage, "empty.raw")
	if e = os.WriteFile(raw, emptyDisk(c.ID), 0600); e != nil {
		return e
	}
	for _, cmd := range []*exec.Cmd{
		exec.Command(p.img, "convert", "-f", "qcow2", "-O", "qcow2", base, system),
		exec.Command(p.img, "resize", "-f", "qcow2", system, "32G"),
		exec.Command(p.img, "convert", "-f", "raw", "-O", "qcow2", raw, data),
		exec.Command(p.img, "resize", "-f", "qcow2", data, "100G"),
	} {
		cmd.Stderr = os.Stderr
		if e = cmd.Run(); e != nil {
			return e
		}
	}
	if p.arch == "aarch64" {
		if e = copyFile(p.vars, filepath.Join(stage, "vars.fd")); e != nil {
			return e
		}
	}
	if e = os.Remove(raw); e != nil {
		return e
	}
	if e = seed(stage, c); e != nil {
		return e
	}
	if e = save(filepath.Join(stage, "config.json"), c); e != nil {
		return e
	}
	return os.Rename(stage, vm)
}

func checkPorts(c config) error {
	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", c.Port))
	if err != nil {
		return err
	}
	return ln.Close()
}

func args(dir string, p platform, c config) []string {
	escape := func(s string) string { return strings.ReplaceAll(s, ",", ",,") }
	path := func(name string) string { return escape(filepath.Join(dir, name)) }
	a := []string{"-name", "agent-" + c.ID, "-uuid", c.ID[:8] + "-" + c.ID[8:12] + "-" + c.ID[12:16] + "-" + c.ID[16:20] + "-" + c.ID[20:],
		"-machine", p.machine, "-accel", p.accel, "-cpu", p.cpu, "-smp", strconv.Itoa(c.CPUs), "-m", strconv.Itoa(c.MemoryMiB),
		"-display", "none", "-monitor", "none", "-pidfile", filepath.Join(dir, "qemu.pid"),
		"-chardev", "file,id=console,path=" + path("console.log"), "-serial", "chardev:console"}
	if p.arch == "aarch64" {
		a = append(a, "-drive", "if=pflash,format=raw,readonly=on,file="+escape(p.code), "-drive", "if=pflash,format=raw,file="+path("vars.fd"))
	}
	return append(a, "-drive", "if=none,id=os,format=qcow2,file="+path("system.qcow2"), "-device", "virtio-blk-pci,drive=os,bootindex=0",
		"-drive", "if=none,id=data,format=qcow2,file="+path("data.qcow2"), "-device", "virtio-blk-pci,drive=data,serial=agentdata",
		"-drive", "if=none,id=seed,format=raw,readonly=on,file="+path("seed.iso"), "-device", "virtio-blk-pci,drive=seed",
		"-device", "virtio-rng-pci",
		"-device", "virtio-serial-pci", "-chardev", controlSocket,
		"-device", "virtserialport,chardev=ops,name=org.viasnake.agent",
		"-netdev", fmt.Sprintf("user,id=net0,hostfwd=tcp:127.0.0.1:%d-:8080", c.Port),
		"-device", "virtio-net-pci,netdev=net0")
}
