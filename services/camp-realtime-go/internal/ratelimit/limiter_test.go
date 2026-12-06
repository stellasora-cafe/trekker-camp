// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ratelimit

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCheckAndCleanup(t *testing.T) {
	l := New(65)
	defer l.Close()
	request := func(url string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		l.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		return w
	}
	path := "/?key=user&limit=3&window=10&cost=2"
	if w := request(path); w.Code != 200 || w.Header().Get("X-RateLimit-Remaining") != "1" {
		t.Fatal(w)
	}
	if w := request(path); w.Code != 429 || w.Header().Get("X-RateLimit-Limit") != "3" || w.Header().Get("Retry-After") != "4" {
		t.Fatal(w)
	}
	for _, url := range []string{"/?key=x&limit=-1&window=1", "/?key=x&limit=1&window=9999999999999", "/?limit=1&window=1", "/?key=x&limit=1&window=1&cost=3"} {
		if request(url).Code != 400 {
			t.Fatal(url)
		}
	}
	for i := range 2000 {
		request(fmt.Sprintf("/?key=%d&limit=1&window=1", i))
	}
	if l.Count() > 65 {
		t.Fatal(l.Count())
	}
	l.clean(time.Now().Add(time.Hour))
	if l.Count() != 0 {
		t.Fatal(l.Count())
	}
}

func TestConcurrentMiddleware(t *testing.T) {
	l := New(64)
	defer l.Close()
	var accepted atomic.Int32
	handler := l.Middleware(Policy{10, 1, time.Hour}, func(*http.Request) string {
		return "client"
	}, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		accepted.Add(1)
	}))
	var wg sync.WaitGroup
	for range 100 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil))
		}()
	}
	wg.Wait()
	if accepted.Load() != 10 {
		t.Fatal(accepted.Load())
	}
}
