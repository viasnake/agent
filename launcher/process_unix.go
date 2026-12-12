//go:build darwin || linux

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/unix"
)

func protect(path string) error { return os.Chmod(path, 0700) }

func lock(f *os.File) error { return unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB) }

func detach(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }

func alive(pid int) (bool, error) {
	e := unix.Kill(pid, 0)
	if errors.Is(e, unix.ESRCH) {
		return false, nil
	}
	return e == nil, e
}

func browse(url string) error { return exec.Command("/usr/bin/open", url).Run() }
