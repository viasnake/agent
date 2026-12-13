package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const usage = `Agent for Fedora Cloud Base 45
  agent doctor                         Check QEMU, acceleration, and VM state
  agent init [--cpus 4] [--memory 8192] [--port 8080] [--no-open]
  agent start [--no-open]              Start or resume initial setup
  agent status                         Show VM and web service state
  agent logs                           Show setup and service logs
  agent stop                           Power off the VM cleanly
  agent restart [--no-open]            Stop and start the same VM
  agent update [--hot]                 Install the Agent bundled with this CLI
  agent backup                         Copy the stopped VM, including secrets
  agent restore BACKUP                 Restore only if no VM exists
  agent destroy --yes                  Delete this stopped VM and its data
`

func main() {
	if e := run(os.Args[1:]); e != nil {
		if errors.Is(e, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, "agent:", e)
		os.Exit(1)
	}
}

func run(argv []string) error {
	if len(argv) == 0 || argv[0] == "--help" || argv[0] == "help" || argv[0] == "-h" {
		fmt.Print(usage)
		return nil
	}
	op := argv[0]
	fs := flag.NewFlagSet(op, flag.ContinueOnError)
	var c config
	var noOpen, hot, yes bool
	switch op {
	case "init":
		fs.IntVar(&c.CPUs, "cpus", 4, "virtual CPU count")
		fs.IntVar(&c.MemoryMiB, "memory", 8192, "RAM in MiB")
		fs.IntVar(&c.Port, "port", 8080, "host UI port")
		fallthrough
	case "start", "restart":
		fs.BoolVar(&noOpen, "no-open", false, "do not open a browser")
	case "update":
		fs.BoolVar(&hot, "hot", false, "only for compatible application updates")
	case "destroy":
		fs.BoolVar(&yes, "yes", false, "delete VM including all data")
	case "stop", "logs", "status", "doctor", "backup", "restore":
	default:
		return errors.New(usage)
	}
	if e := fs.Parse(argv[1:]); e != nil {
		return e
	}
	if op == "restore" && fs.NArg() != 1 || op != "restore" && fs.NArg() != 0 {
		return errors.New(usage)
	}
	if op == "destroy" && !yes {
		return errors.New("destroy requires --yes. Make a backup before deleting data")
	}
	p, e := host()
	if e != nil {
		return e
	}
	base, e := os.UserConfigDir()
	if e != nil {
		return e
	}
	if runtime.GOOS == "windows" {
		base = os.Getenv("LOCALAPPDATA")
	}
	if !filepath.IsAbs(base) {
		return errors.New("missing absolute user data directory")
	}
	home := filepath.Join(base, "ViasnakeAgent")
	if e = os.MkdirAll(home, 0700); e != nil {
		return e
	}
	info, e := os.Lstat(home)
	if e != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("unsafe data directory")
	}
	if e = protect(home); e != nil {
		return e
	}
	path := filepath.Join(home, "agent.lock")
	if _, e = os.Lstat(path); !errors.Is(e, os.ErrNotExist) && !regular(path) {
		return errors.New("unsafe lock file")
	}
	f, e := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer f.Close()
	if e = lock(f); e != nil {
		return fmt.Errorf("VM operation in progress or lock unavailable: %w", e)
	}
	m := machine{home: home, dir: filepath.Join(home, "vm"), p: p}
	if op == "doctor" {
		fmt.Printf("QEMU %s (%s, %s)\nStorage %s\n", p.qemu, p.arch, p.accel, home)
		if e = p.probe(); e != nil {
			return e
		}
		fmt.Println("Acceleration available")
	}
	if op == "restore" {
		return m.restore(fs.Arg(0))
	}
	if op == "init" {
		if e = create(home, p, c); e != nil {
			return e
		}
	}
	if _, e = os.Lstat(m.dir); errors.Is(e, os.ErrNotExist) && (op == "doctor" || op == "status" || op == "stop") {
		fmt.Println("Not initialized. Run agent init")
		return nil
	}
	m.c, e = readVM(m.dir, p.arch)
	if e != nil {
		return e
	}
	// Keep the local socket name short even when the profile path is long.
	// All executable, VM and storage paths have already been resolved.
	if op != "backup" && op != "destroy" {
		if e = os.Chdir(m.dir); e != nil {
			return e
		}
	}
	switch op {
	case "init", "start":
		return m.start("", !noOpen)
	case "restart":
		if e = m.stop(); e != nil {
			return e
		}
		return m.start("", !noOpen)
	case "stop":
		return m.stop()
	case "status", "doctor", "logs":
		running, e := m.state()
		if e != nil {
			return e
		}
		if !running {
			fmt.Println("Stopped")
			if op == "doctor" {
				return checkPorts(m.c)
			}
			return nil
		}
		if op == "logs" {
			logs, err := m.request("logs", 30*time.Second)
			fmt.Print(logs)
			return err
		}
		if _, e = m.request("status", 15*time.Second); e != nil {
			return e
		}
		if !m.web() {
			return errors.New("VM running, web service unavailable")
		}
		fmt.Println("Running", m.link())
		return nil
	case "update":
		if hot {
			return m.start("hot", false)
		}
		return m.start("update", false)
	case "backup":
		return m.backup()
	case "destroy":
		return m.destroy()
	}
	return errors.New(usage)
}
