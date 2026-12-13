package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestImageResumesTruncatedBodyOnMirror(t *testing.T) {
	const body = "verified cloud disk"
	const cut = 8
	im := cloudImage{int64(len(body)), fmt.Sprintf("%x", sha256.Sum256([]byte(body)))}
	path := filepath.Join(t.TempDir(), "disk.qcow2")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/primary":
			w.Header().Set("Content-Length", fmt.Sprint(len(body)))
			io.WriteString(w, body[:cut])
		case "/mirror":
			if r.Header.Get("Range") != "bytes=8-" {
				t.Errorf("missing resume request: %q", r.Header.Get("Range"))
				http.Error(w, "bad range", http.StatusRequestedRangeNotSatisfiable)
				return
			}
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", cut, len(body)-1, len(body)))
			w.WriteHeader(http.StatusPartialContent)
			io.WriteString(w, body[cut:])
		}
	}))
	defer server.Close()

	must(t, im.download(t.Context(), server.Client(), path, server.URL+"/primary", server.URL+"/mirror"))
	data, err := os.ReadFile(path)
	must(t, err)
	if string(data) != body || regular(path+".part") {
		t.Fatal("did not publish exactly the reconstructed image")
	}
}

func TestImageRetainsPartialBytesAcrossInitAndReplacesThemOnFullResponse(t *testing.T) {
	const body = "abcdefgh"
	im := cloudImage{int64(len(body)), fmt.Sprintf("%x", sha256.Sum256([]byte(body)))}
	path := filepath.Join(t.TempDir(), "disk.qcow2")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/short":
			w.Header().Set("Content-Length", "8")
			io.WriteString(w, "abc")
		case "/misaligned":
			w.Header().Set("Content-Range", "bytes 2-6/8")
			w.WriteHeader(http.StatusPartialContent)
			io.WriteString(w, "cdefg")
		case "/full":
			if r.Header.Get("Range") != "bytes=3-" {
				t.Errorf("lost partial image on restart")
			}
			io.WriteString(w, body)
		case "/corrupt":
			io.WriteString(w, "abcdefgX")
		}
	}))
	defer server.Close()
	download := func(endpoint string) error {
		return im.download(t.Context(), server.Client(), path, server.URL+endpoint)
	}
	if err := download("/corrupt"); err == nil || regular(path) || regular(path+".part") {
		t.Fatal("checksum failure left a usable or resumable image")
	}
	if err := download("/short"); !errors.Is(err, io.ErrUnexpectedEOF) || regular(path) {
		t.Fatalf("incomplete image was not rejected: %v", err)
	}
	if err := download("/misaligned"); err == nil || regular(path) {
		t.Fatal("accepted a range from the wrong offset")
	}
	prefix, err := os.ReadFile(path + ".part")
	must(t, err)
	if string(prefix) != "abc" {
		t.Fatal("wrong range damaged previously received bytes")
	}
	must(t, download("/full"))
	data, err := os.ReadFile(path)
	must(t, err)
	if string(data) != body {
		t.Fatal("appended a full response to the partial image")
	}
}
