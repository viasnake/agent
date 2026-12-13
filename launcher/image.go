package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type cloudImage struct {
	size   int64
	sha256 string
}

// Fedora-Cloud-45-1.4-<arch>-CHECKSUM
var images = map[string]cloudImage{
	"x86_64":  {606732288, "50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0"},
	"aarch64": {596705280, "1632acc8bc14d45b6c9596a0acc71b070d3748d1abdcf1a519be5c983bb0286c"},
}

func image(home, arch string) (string, error) {
	spec, ok := images[arch]
	if !ok {
		return "", errors.New("unsupported Fedora image architecture")
	}
	name := "Fedora-Cloud-Base-Generic-45-1.4." + arch + ".qcow2"
	path := filepath.Join(home, name)
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		if regular(path) {
			if hash, e := digest(path); e == nil && hash == spec.sha256 {
				return path, nil
			}
		}
		return "", fmt.Errorf("invalid cached image, review %s", path)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	client := &http.Client{CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if r.URL.Scheme != "https" || len(via) > 6 {
			return errors.New("invalid image redirect")
		}
		return nil
	}}
	suffix := "/pub/fedora/linux/releases/45/Cloud/" + arch + "/images/" + name
	primary := "https://dl.fedoraproject.org" + suffix
	mirror := "https://download.fedoraproject.org" + suffix
	fmt.Println("Downloading", name)
	if err := spec.download(ctx, client, path, primary, mirror, primary, mirror); err != nil {
		return "", fmt.Errorf("download %s: %w", name, err)
	}
	return path, nil
}

func (im cloudImage) download(ctx context.Context, client *http.Client, path string, sources ...string) error {
	part := path + ".part"
	var last error
	for i, url := range sources {
		info, err := os.Lstat(part)
		var offset int64
		if err == nil {
			if !info.Mode().IsRegular() || info.Size() > im.size {
				return fmt.Errorf("invalid partial image, review %s", part)
			}
			offset = info.Size()
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}

		if offset < im.size {
			if i > 0 {
				fmt.Fprintf(os.Stderr, "Retrying Fedora download (%d/%d) after %v\n", i+1, len(sources), last)
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(time.Second << (i - 1)):
				}
			}
			if offset > 0 {
				fmt.Printf("Resuming at %d of %d bytes\n", offset, im.size)
			}
			err = im.receive(ctx, client, url, part, offset)
			if err != nil {
				var diskErr *os.PathError
				if errors.As(err, &diskErr) || ctx.Err() != nil {
					return err
				}
				last = err
				continue
			}
		}
		hash, err := digest(part)
		if err != nil {
			return err
		}
		if hash == im.sha256 {
			return os.Rename(part, path)
		}
		if err := os.Remove(part); err != nil {
			return err
		}
		last = errors.New("Fedora SHA-256 mismatch, discarded partial image")
	}
	return last
}

func (im cloudImage) receive(ctx context.Context, client *http.Client, url, part string, offset int64) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept-Encoding", "identity")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	host := res.Request.URL.Host
	switch res.StatusCode {
	case http.StatusOK:
		// A mirror may ignore Range. Never append a full response.
		offset = 0
	case http.StatusPartialContent:
		want := fmt.Sprintf("bytes %d-%d/%d", offset, im.size-1, im.size)
		if res.Header.Get("Content-Range") != want {
			return fmt.Errorf("%s: wrong Content-Range, expected %s", host, want)
		}
	default:
		return fmt.Errorf("%s: %s", host, res.Status)
	}
	remaining := im.size - offset
	if res.ContentLength >= 0 && res.ContentLength != remaining {
		return fmt.Errorf("%s: expected %d bytes, got Content-Length %d", host, remaining, res.ContentLength)
	}
	flags := os.O_WRONLY | os.O_APPEND
	if offset == 0 {
		if err := os.Remove(part); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		flags = os.O_WRONLY | os.O_CREATE | os.O_EXCL
	}
	f, err := os.OpenFile(part, flags, 0600)
	if err != nil {
		return err
	}
	n, readErr := io.Copy(f, io.LimitReader(res.Body, remaining))
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	if n != remaining || readErr != nil {
		if readErr == nil {
			readErr = io.ErrUnexpectedEOF
		}
		return fmt.Errorf("%s: received %d of %d bytes: %w", host, offset+n, im.size, readErr)
	}
	return nil
}
