package main

import (
	"bufio"
	"fmt"
	"net"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestQEMUProbe(t *testing.T) {
	qemu, err := exec.LookPath("qemu-system-x86_64")
	if err != nil {
		t.Skip("qemu-system-x86_64 is not installed")
	}
	// Exercise a real QEMU process without requiring hardware virtualization in CI.
	p := platform{qemu: qemu, machine: "q35", cpu: "qemu64", accel: "tcg"}
	must(t, p.probe())

	p.cpu = "unknown-agent-test-cpu"
	err = p.probe()
	if err == nil || !strings.Contains(err.Error(), p.cpu) {
		t.Fatalf("missing QEMU startup diagnostic: %v", err)
	}
}

func TestProbeStopsOnRejectedNegotiation(t *testing.T) {
	client, server := net.Pipe()
	defer server.Close()
	deadline := time.Now().Add(3 * time.Second)
	must(t, client.SetDeadline(deadline))
	must(t, server.SetDeadline(deadline))
	done := make(chan error, 1)
	go func() {
		defer client.Close()
		done <- negotiateQMP(client)
	}()

	// A synchronous pipe also catches a client that sends commands before reading.
	_, err := fmt.Fprintln(server, `{"QMP":{"version":{"package":"test"},"capabilities":[]}}`)
	must(t, err)
	reader := bufio.NewReader(server)
	_, err = reader.ReadString('\n')
	must(t, err)
	_, err = fmt.Fprintln(server, `{"error":{"class":"GenericError","desc":"negotiation refused"}}`)
	must(t, err)
	if err := <-done; err == nil || !strings.Contains(err.Error(), "negotiation refused") {
		t.Fatalf("lost QMP error: %v", err)
	}
	if line, _ := reader.ReadString('\n'); line != "" {
		t.Fatalf("sent another command after failure: %q", line)
	}
}
