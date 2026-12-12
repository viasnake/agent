package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Exercise the selected accelerator and the same local socket backend used
// by virtio-serial. Only this paused, diskless process exposes a QMP monitor.
func (p platform) probe() error {
	dir, err := os.MkdirTemp("", "agent-probe-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err := protect(dir); err != nil {
		return err
	}
	// Keep both socket paths short even with a long Windows profile path.
	cwd, err := os.Getwd()
	if err != nil {
		return err
	}
	if err := os.Chdir(dir); err != nil {
		return err
	}
	defer os.Chdir(cwd)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, p.qemu, "-machine", p.machine, "-accel", p.accel, "-cpu", p.cpu,
		"-S", "-nodefaults", "-display", "none", "-serial", "none", "-monitor", "none",
		"-chardev", controlSocket, "-mon", "chardev=ops,mode=control")
	var log strings.Builder
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start QEMU %s probe: %w", p.accel, err)
	}
	exited := make(chan struct{})
	var exitErr error
	go func() {
		exitErr = cmd.Wait()
		close(exited)
	}()

	err = checkMonitor(ctx, exited)
	if err != nil {
		cancel()
	}
	<-exited
	if err == nil && ctx.Err() != nil {
		err = fmt.Errorf("waiting for QEMU to quit: %w", ctx.Err())
	} else if err == nil && exitErr != nil {
		err = fmt.Errorf("exit after QMP quit: %w", exitErr)
	}
	if err == nil {
		return nil
	}
	if msg := strings.TrimSpace(log.String()); msg != "" {
		err = fmt.Errorf("%w\n%s", err, msg)
	}
	return fmt.Errorf("QEMU %s probe: %w", p.accel, err)
}

func checkMonitor(ctx context.Context, exited <-chan struct{}) error {
	poll := time.NewTicker(50 * time.Millisecond)
	defer poll.Stop()
	var dialer net.Dialer
	var last error
	for {
		select {
		case <-exited:
			return errors.New("QEMU exited before opening the control socket")
		case <-ctx.Done():
			return fmt.Errorf("waiting for control socket: %w", errors.Join(ctx.Err(), last))
		case <-poll.C:
			conn, err := dialer.DialContext(ctx, "unix", "agent.sock")
			if err != nil {
				last = err
				continue
			}
			defer conn.Close()
			deadline, _ := ctx.Deadline()
			if err := conn.SetDeadline(deadline); err != nil {
				return err
			}
			if err := negotiateQMP(conn); err != nil {
				return err
			}
			// Keep the monitor open until QEMU has processed quit.
			<-exited
			return nil
		}
	}
}

func negotiateQMP(conn io.ReadWriter) error {
	dec := json.NewDecoder(io.LimitReader(conn, 64<<10))
	var greeting struct {
		QMP *struct{ Version json.RawMessage }
	}
	if err := dec.Decode(&greeting); err != nil {
		return fmt.Errorf("reading QMP greeting: %w", err)
	}
	if greeting.QMP == nil || len(greeting.QMP.Version) == 0 {
		return errors.New("missing QMP greeting")
	}

	if _, err := fmt.Fprintln(conn, `{"execute":"qmp_capabilities"}`); err != nil {
		return fmt.Errorf("sending QMP capabilities: %w", err)
	}
	var reply struct {
		Error  *struct{ Desc string }
		Return *struct{}
	}
	if err := dec.Decode(&reply); err != nil {
		return fmt.Errorf("waiting for QMP capabilities: %w", err)
	}
	if reply.Error != nil {
		return fmt.Errorf("QMP capabilities: %s", reply.Error.Desc)
	}
	if reply.Return == nil {
		return errors.New("missing QMP capabilities acknowledgement")
	}
	// QEMU may exit before replying to quit. The caller checks its exit status.
	if _, err := fmt.Fprintln(conn, `{"execute":"quit"}`); err != nil {
		return fmt.Errorf("sending QMP quit: %w", err)
	}
	return nil
}
