package main

import (
	_ "embed"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kdomanski/iso9660"
)

//go:embed guest/cloud-init.yaml
var cloudConfig string

//go:embed guest/control.sh
var control string

//go:embed guest/data.sh
var diskSetup string

func scriptBlock(script, name, value string) string {
	script = strings.ReplaceAll(strings.TrimSpace(script), name, value)
	return strings.ReplaceAll(script, "\n", "\n      ")
}

func seed(dir string, c config) error {
	data := strings.NewReplacer(
		"@VOLUME@", scriptBlock(diskSetup, "@ID@", c.ID),
		"@CONTROL@", scriptBlock(control, "@PORT@", fmt.Sprint(c.Port)),
	).Replace(cloudConfig)
	w, err := iso9660.NewWriter()
	if err != nil {
		return err
	}
	defer w.Cleanup()
	if err = w.AddFile(strings.NewReader(data), "user-data"); err != nil {
		return err
	}
	if err = w.AddFile(strings.NewReader("instance-id: "+c.ID+"\nlocal-hostname: agent\n"), "meta-data"); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, "seed.iso"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err = w.WriteTo(f, "cidata"); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
