// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

func TestHealthzAndIdenticon(t *testing.T) {
	srv, err := New(DefaultConfig())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	// Identicon miss -> valid PNG
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/identicon/trekker-42", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("identicon status = %d", rec.Code)
	}
	if rec.Header().Get("X-Cache") != "MISS" {
		t.Fatalf("expected X-Cache=MISS, got %q", rec.Header().Get("X-Cache"))
	}
	if _, err := png.Decode(bytes.NewReader(rec.Body.Bytes())); err != nil {
		t.Fatalf("identicon response is not valid PNG: %v", err)
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected ETag header")
	}

	// Second request hits LRU cache & honors If-None-Match
	req2 := httptest.NewRequest(http.MethodGet, "/identicon/trekker-42", nil)
	req2.Header.Set("If-None-Match", etag)
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified, got %d", rec2.Code)
	}
	if rec2.Header().Get("X-Cache") != "HIT" {
		t.Fatalf("expected X-Cache=HIT, got %q", rec2.Header().Get("X-Cache"))
	}

	// Healthz reports cache hits
	recH := httptest.NewRecorder()
	srv.ServeHTTP(recH, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if recH.Code != http.StatusOK {
		t.Fatalf("healthz status = %d", recH.Code)
	}
	var health map[string]any
	if err := json.Unmarshal(recH.Body.Bytes(), &health); err != nil {
		t.Fatalf("invalid healthz JSON: %v", err)
	}
	if health["status"] != "ok" {
		t.Fatalf("unexpected health status: %+v", health)
	}
}

func TestProxy_SingleflightCacheAndSecurity(t *testing.T) {
	var upstreamHits atomic.Int32
	smallPNG := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	largeMedia := bytes.Repeat([]byte("a"), 2048)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/small.png":
			upstreamHits.Add(1)
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(smallPNG)
		case "/large.bin":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(largeMedia)
		case "/xss.html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<script>alert(1)</script>"))
		case "/xss.svg":
			w.Header().Set("Content-Type", "image/svg+xml")
			_, _ = w.Write([]byte("<svg/>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	// Default config blocks private/loopback SSRF
	strictSrv, err := New(DefaultConfig())
	if err != nil {
		t.Fatalf("New strict: %v", err)
	}
	defer strictSrv.Close()

	recSSRF := httptest.NewRecorder()
	strictSrv.ServeHTTP(recSSRF, httptest.NewRequest(http.MethodGet, "/proxy/img.png?url="+url.QueryEscape(upstream.URL+"/small.png"), nil))
	if recSSRF.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for loopback SSRF, got %d", recSSRF.Code)
	}

	// Test server with AllowPrivateUpstream=true for functional tests
	cfg := DefaultConfig()
	cfg.AllowPrivateUpstream = true
	cfg.CacheEntryMaxBytes = 512
	cfg.MaxBodyBytes = 4096
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	// Concurrent requests to same small image coalesce into a single upstream fetch.
	const concurrency = 12
	var wg sync.WaitGroup
	wg.Add(concurrency)
	for i := 0; i < concurrency; i++ {
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/proxy/img.png?url="+url.QueryEscape(upstream.URL+"/small.png"), nil))
			if rec.Code != http.StatusOK {
				t.Errorf("unexpected status %d", rec.Code)
			}
			if !bytes.Equal(rec.Body.Bytes(), smallPNG) {
				t.Errorf("unexpected body len=%d", rec.Body.Len())
			}
			if rec.Header().Get("Content-Security-Policy") == "" {
				t.Errorf("missing CSP header")
			}
		}()
	}
	wg.Wait()
	if got := upstreamHits.Load(); got != 1 {
		t.Fatalf("expected 1 upstream fetch across %d concurrent requests, got %d", concurrency, got)
	}

	// Large media bypasses memory cache and streams directly.
	recLarge := httptest.NewRecorder()
	srv.ServeHTTP(recLarge, httptest.NewRequest(http.MethodGet, "/proxy/v.mp4?url="+url.QueryEscape(upstream.URL+"/large.bin"), nil))
	if recLarge.Code != http.StatusOK || recLarge.Header().Get("X-Cache") != "BYPASS" {
		t.Fatalf("expected 200 BYPASS for large media, got status=%d cache=%q", recLarge.Code, recLarge.Header().Get("X-Cache"))
	}
	if !bytes.Equal(recLarge.Body.Bytes(), largeMedia) {
		t.Fatalf("large media body mismatch: len=%d", recLarge.Body.Len())
	}

	// HTML & SVG are rejected.
	for _, blockedPath := range []string{"/xss.html", "/xss.svg"} {
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/proxy/bad?url="+url.QueryEscape(upstream.URL+blockedPath), nil))
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415 for %s, got %d", blockedPath, rec.Code)
		}
	}

	// Loop guard rejects requests carrying camp-media-go User-Agent.
	reqLoop := httptest.NewRequest(http.MethodGet, "/proxy/img.png?url="+url.QueryEscape(upstream.URL+"/small.png"), nil)
	reqLoop.Header.Set("User-Agent", "camp-media-go/1.0")
	recLoop := httptest.NewRecorder()
	srv.ServeHTTP(recLoop, reqLoop)
	if recLoop.Code != http.StatusLoopDetected {
		t.Fatalf("expected 508 Loop Detected, got %d", recLoop.Code)
	}
}

func TestFiles_ServesStaticAndBlocksTraversal(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "hello.txt"), []byte("trekker-camp"), 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	cfg := DefaultConfig()
	cfg.FilesDir = dir
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/files/hello.txt", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "trekker-camp" {
		t.Fatalf("unexpected file response: status=%d body=%q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}

	recTraversal := httptest.NewRecorder()
	srv.ServeHTTP(recTraversal, httptest.NewRequest(http.MethodGet, "/files/..%2F..%2Fetc%2Fpasswd", nil))
	if recTraversal.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for traversal, got %d", recTraversal.Code)
	}
}
