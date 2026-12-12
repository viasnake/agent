package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"time"
)

func readVM(dir, arch string) (config, error) {
	var c config
	info, e := os.Lstat(dir)
	if e != nil {
		return c, e
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return c, errors.New("unsafe VM directory")
	}
	files, e := os.ReadDir(dir)
	if e != nil {
		return c, e
	}
	for _, f := range files {
		if f.Name() == "agent.sock" && f.Type()&os.ModeSocket != 0 {
			continue
		}
		if !regular(filepath.Join(dir, f.Name())) {
			return c, fmt.Errorf("unsafe VM file %s", f.Name())
		}
	}
	b, e := os.ReadFile(filepath.Join(dir, "config.json"))
	if e != nil {
		return c, e
	}
	if e = json.Unmarshal(b, &c); e != nil {
		return c, e
	}
	if e = c.validate(arch); e != nil {
		return c, e
	}
	for _, f := range c.files() {
		p := filepath.Join(dir, f)
		if s, e := os.Lstat(p); e != nil || s.Size() == 0 || !s.Mode().IsRegular() {
			return c, fmt.Errorf("missing or invalid %s. Restore a backup", p)
		}
	}
	return c, nil
}

func (c config) files() []string {
	names := []string{"config.json", "seed.iso", "system.qcow2", "data.qcow2"}
	if c.Arch == "aarch64" {
		names = append(names, "vars.fd")
	}
	return names
}

func (m machine) offline() error {
	running, e := m.state()
	if e != nil {
		return e
	}
	if running {
		return errors.New("stop the VM with agent stop first")
	}
	return nil
}

func snapshot(src, dst, arch string, restore bool) error {
	if _, e := os.Lstat(dst); !errors.Is(e, os.ErrNotExist) {
		return fmt.Errorf("destination must not exist: %s", dst)
	}
	c, e := readVM(src, arch)
	if e != nil {
		return e
	}
	tmp, e := os.MkdirTemp(filepath.Dir(dst), "copy-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(tmp)
	names := c.files()
	actual := map[string]string{}
	for _, name := range names {
		from, to := filepath.Join(src, name), filepath.Join(tmp, name)
		if e = copyFile(from, to); e != nil {
			return e
		}
		if actual[name], e = digest(to); e != nil {
			return e
		}
	}
	const manifest = "SHA256.json"
	if restore {
		var expected map[string]string
		b, e := os.ReadFile(filepath.Join(src, manifest))
		if e != nil {
			return e
		}
		if json.Unmarshal(b, &expected) != nil || !reflect.DeepEqual(expected, actual) {
			return errors.New("incomplete or damaged backup")
		}
	} else if e = save(filepath.Join(tmp, manifest), actual); e != nil {
		return e
	}
	return os.Rename(tmp, dst)
}

func (m machine) backup() error {
	if e := m.offline(); e != nil {
		return e
	}
	name := "backup-" + time.Now().UTC().Format("20060102-150405")
	dst := filepath.Join(m.home, name)
	if e := snapshot(m.dir, dst, m.p.arch, false); e != nil {
		return e
	}
	fmt.Println("Private backup including credentials:", dst)
	return nil
}

func (m machine) restore(name string) error {
	if !regexp.MustCompile(`^backup-[0-9]{8}-[0-9]{6}$`).MatchString(name) {
		return errors.New("supply a backup name, e.g. backup-20261201-120000")
	}
	return snapshot(filepath.Join(m.home, name), m.dir, m.p.arch, true)
}

func (m machine) destroy() error {
	if e := m.offline(); e != nil {
		return e
	}
	known := map[string]bool{"console.log": true, "qemu.log": true, "launch.pid": true, "qemu.pid": true}
	for _, name := range m.c.files() {
		known[name] = true
	}
	contents, e := os.ReadDir(m.dir)
	if e != nil {
		return e
	}
	for _, item := range contents {
		if item.Name() == "agent.sock" && item.Type()&os.ModeSocket != 0 {
			continue
		}
		if !known[item.Name()] || !regular(filepath.Join(m.dir, item.Name())) {
			return fmt.Errorf("unexpected VM entry: %s", item.Name())
		}
	}
	return os.RemoveAll(m.dir)
}
