// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package feedcache

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func get(c *Cache, path, etag string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	if etag != "" {
		r.Header.Set("If-None-Match", etag)
	}
	w := httptest.NewRecorder()
	c.ServeHTTP(w, r)
	return w
}

func TestSingleflightAndValidators(t *testing.T) {
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/@camp.atom?lang=zh" {
			t.Error(r.URL)
		}
		if calls.Add(1) == 1 {
			close(started)
		}
		<-release
		w.Header().Set("Content-Type", "application/atom+xml")
		fmt.Fprint(w, "<feed/>")
	}))
	defer srv.Close()
	origin, _ := url.Parse(srv.URL)
	c := New(*origin, time.Minute, 4096)
	const path = "/feed/@camp.atom?lang=zh"
	var wg sync.WaitGroup
	for range 30 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := get(c, path, "")
			if w.Code != 200 || w.Body.String() != "<feed/>" {
				t.Error(w)
			}
		}()
	}
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("no origin request")
	}
	close(release)
	wg.Wait()
	hit := get(c, path, "")
	if hit.Header().Get("X-Cache") != "HIT" || calls.Load() != 1 {
		t.Fatal(hit, calls.Load())
	}
	etag := hit.Header().Get("ETag")
	if etag == "" {
		t.Fatal("missing etag")
	}
	w := get(c, path, "W/"+etag)
	if w.Code != 304 || w.Body.Len() != 0 {
		t.Fatal(w)
	}
}

func TestStaleAndByteEviction(t *testing.T) {
	var status atomic.Int32
	status.Store(200)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"feed"`)
		w.WriteHeader(int(status.Load()))
		fmt.Fprint(w, "data")
	}))
	defer srv.Close()
	origin, _ := url.Parse(srv.URL)
	c := New(*origin, time.Minute, 250)
	w := get(c, "/feed/a", "")
	if w.Header().Get("X-Cache") != "MISS" {
		t.Fatal(w)
	}
	item := c.lru.Front().Value.(*entry)
	item.expires = time.Now().Add(-time.Second)
	status.Store(503)
	w = get(c, "/feed/a", "")
	if w.Code != 200 || w.Header().Get("X-Cache") != "STALE" || w.Body.String() != "data" {
		t.Fatal(w)
	}
	item.expires = time.Now().Add(-2 * time.Minute)
	if get(c, "/feed/a", "").Code != 502 {
		t.Fatal("stale retention")
	}
	status.Store(200)
	get(c, "/feed/a", "")
	get(c, "/feed/b", "")
	if c.lru.Len() != 1 || c.used > c.budget {
		t.Fatal(c.Stats())
	}
	if get(c, "/feed/a", "").Header().Get("X-Cache") != "MISS" {
		t.Fatal("expected eviction")
	}
}
