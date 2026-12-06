// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package dispatcher

import (
	"camp/realtime/internal/ssrf"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func post(handler http.HandlerFunc, body string) int {
	w := httptest.NewRecorder()
	handler(w, httptest.NewRequest("POST", "/", strings.NewReader(body)))
	return w.Code
}

func webhook(url string) string {
	return fmt.Sprintf(`{"url":%q,"secret":"key","eventId":"id","type":"note","body":{"id":1}}`, url)
}

func TestSignedDeliveryAndRetries(t *testing.T) {
	for _, tc := range []struct {
		status, attempts int
		sent             uint64
	}{{500, 3, 0}, {400, 1, 0}, {204, 1, 1}} {
		var count atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			data, _ := io.ReadAll(r.Body)
			mac := hmac.New(sha256.New, []byte("key"))
			mac.Write(data)
			if string(data) != `{"eventId":"id","type":"note","body":{"id":1}}` || r.Header.Get("X-Misskey-Hook-Signature") != hex.EncodeToString(mac.Sum(nil)) || r.Header.Get("X-Misskey-Hook-Secret") != "key" {
				t.Errorf("incorrect signed event %s", data)
			}
			count.Add(1)
			w.WriteHeader(tc.status)
		}))
		p := New(1, 2, ssrf.Policy{AllowPrivateUpstream: true})
		p.delay = time.Millisecond
		if status := post(p.Webhook, webhook(srv.URL)); status != 202 {
			t.Fatal(status)
		}
		p.Close(context.Background())
		srv.Close()
		if int(count.Load()) != tc.attempts || p.sent.Load() != tc.sent || p.failed.Load() != 1-tc.sent {
			t.Fatal(tc, p.Stats())
		}
	}
}

func TestBackpressureDrainAndPush(t *testing.T) {
	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Content-Encoding") != "aes128gcm" || r.Header.Get("TTL") != "60" || r.Header.Get("Authorization") != "vapid test" {
			t.Error("push headers")
		}
		b, _ := io.ReadAll(r.Body)
		if string(b) != "cipher" {
			t.Error("push payload")
		}
		entered <- struct{}{}
		<-release
		w.WriteHeader(201)
	}))
	defer srv.Close()
	p := New(1, 1, ssrf.Policy{AllowPrivateUpstream: true})
	body := fmt.Sprintf(`{"url":%q,"authorization":"vapid test","ttl":60,"payload":"Y2lwaGVy"}`, srv.URL)
	first := post(p.Push, body)
	if first != 202 {
		close(release)
		t.Fatal(first)
	}
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("worker did not start")
	}
	second, third := post(p.Push, body), post(p.Push, body)
	close(release)
	p.Close(context.Background())
	if second != 202 || third != 429 || post(p.Push, body) != 503 || p.sent.Load() != 2 {
		t.Fatal(second, third, p.Stats())
	}
}

func TestRejectInvalid(t *testing.T) {
	p := New(1, 1, ssrf.Policy{})
	defer p.Close(context.Background())
	for _, s := range []string{"{", "{}", webhook("http://127.0.0.1"), webhook("file:///etc/hosts"), webhook("http://8.8.8.8") + " {}"} {
		if status := post(p.Webhook, s); status != 400 {
			t.Fatal(s, status)
		}
	}
}
