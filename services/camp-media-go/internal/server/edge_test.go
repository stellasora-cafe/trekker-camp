// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/videothumb"
)

func request(s *Server, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
	return w
}

func testEdge(t *testing.T, body http.HandlerFunc) (*Server, string) {
	t.Helper()
	upstream := httptest.NewServer(body)
	t.Cleanup(upstream.Close)
	cfg := DefaultConfig()
	cfg.AllowPrivateUpstream = true
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, upstream.URL
}

func TestProxyVariantCache(t *testing.T) {
	var input bytes.Buffer
	if err := png.Encode(&input, image.NewRGBA(image.Rect(0, 0, 1024, 128))); err != nil {
		t.Fatal(err)
	}
	s, up := testEdge(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Write(input.Bytes())
	})
	// The input exceeds the entry limit, the resized representation fits.
	s.cfg.CacheEntryMaxBytes = int64(input.Len() - 1)
	path := "/proxy/file?url=" + url.QueryEscape(up)
	for _, tc := range []struct {
		flags string
		width int
		cache string
	}{
		{"&preview=1", 512, "MISS"}, {"&thumbnail=1", 512, "HIT"}, {"&avatar=1", 320, "MISS"},
		{"&emoji=1&avatar=1", 128, "MISS"}, {"&emoji=1", 128, "HIT"}, {"", 1024, "BYPASS"},
	} {
		w := request(s, path+tc.flags)
		cfg, err := png.DecodeConfig(w.Body)
		if err != nil || cfg.Width != tc.width || w.Header().Get("X-Cache") != tc.cache || w.Header().Get("Content-Security-Policy") == "" {
			t.Fatalf("%s: width=%d headers=%v err=%v", tc.flags, cfg.Width, w.Header(), err)
		}
	}
}

func TestURLFetch(t *testing.T) {
	s, up := testEdge(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/1", "/2", "/3":
			http.Redirect(w, r, fmt.Sprintf("/%d", int(r.URL.Path[1]-'0')+1), 302)
		case "/extra":
			http.Redirect(w, r, "/1", 302)
		case "/4":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprintf(w, "<title>%s</title><meta property='og:image' content='cover.png'>", r.Header.Get("Accept-Language"))
		case "/big":
			w.Header().Set("Content-Type", "text/html")
			w.(http.Flusher).Flush()
			fmt.Fprint(w, strings.Repeat("a", (2<<20)+1))
		default:
			w.Header().Set("Content-Type", "image/png")
		}
	})
	get := func(path, lang string) *httptest.ResponseRecorder {
		return request(s, "/url?url="+url.QueryEscape(up+path)+"&lang="+lang)
	}
	for _, tc := range []struct{ lang, cache string }{{"zh-CN", "MISS"}, {"zh-CN", "HIT"}, {"en", "MISS"}} {
		w := get("/1", tc.lang)
		var p struct{ Title, Thumbnail string }
		if err := json.Unmarshal(w.Body.Bytes(), &p); err != nil || p.Title != tc.lang || p.Thumbnail != up+"/cover.png" || w.Header().Get("X-Cache") != tc.cache || w.Header().Get("Cache-Control") != "public, max-age=900" {
			t.Fatalf("preview %d %v %v %v", w.Code, p, w.Header(), err)
		}
	}
	for path, want := range map[string]int{"/big": 413, "/image": 415, "/extra": 502} {
		if got := get(path, "").Code; got != want {
			t.Errorf("%s: %d, want %d", path, got, want)
		}
	}
}

type testFrame struct{ calls int }

func (f *testFrame) Frame(_ context.Context, in, out, _ string) error {
	f.calls++
	return os.WriteFile(out, []byte("frame"), 0600)
}

func TestVideoRoutes(t *testing.T) {
	s, up := testEdge(t, func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "video") })
	q := "?thumbnail=1&url=" + url.QueryEscape(up)
	runner := &testFrame{}
	s.videos = videothumb.New(runner, 1, time.Second, 100)
	for _, tc := range []struct{ path, state string }{{"/video-thumbnail/thumbnail.webp", "MISS"}, {"/video-thumbnail", "HIT"}} {
		w := request(s, tc.path+q)
		if w.Code != 200 || w.Body.String() != "frame" || w.Header().Get("Content-Type") != "image/jpeg" || !strings.Contains(w.Header().Get("Cache-Control"), "immutable") || w.Header().Get("X-Cache") != tc.state {
			t.Fatalf("%s: %d %v", tc.path, w.Code, w.Header())
		}
	}
	if runner.calls != 1 {
		t.Fatalf("%d jobs", runner.calls)
	}
	s.videos = videothumb.New(videothumb.FFmpeg("camp-absent-ffmpeg"), 1, time.Second, 100)
	if w := request(s, "/video-thumbnail?url="+url.QueryEscape(up+"/other")); w.Code != 503 {
		t.Fatalf("missing ffmpeg: %d", w.Code)
	}
}

func TestEdgeBlocksPrivateURLs(t *testing.T) {
	s, err := New(DefaultConfig())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, path := range []string{"/url", "/video-thumbnail"} {
		if w := request(s, path+"?url=http://127.0.0.1/"); w.Code != 403 {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}
