// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestInflightAuthenticationCannotRestoreRevokedSession(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			<-release
			io.WriteString(w, `{"ok":true,"userId":"alice","sessionId":"a"}`)
		} else {
			io.WriteString(w, `{"ok":false,"revoked":true}`)
		}
	}))
	defer server.Close()
	h := New(nil)
	h.EnableClients(server.URL, "secret", false)
	h.RedisState(true)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	token := "cs_alice"
	creds := clientCredentials{Token: &token, Protocol: "web-v1"}
	result := make(chan authResult, 2)
	verify := func() {
		got, _ := h.auth.verify(ctx, creds)
		result <- got
	}
	go verify()
	select {
	case <-started:
	case <-ctx.Done():
		close(release)
		t.Fatal("authentication did not reach upstream")
	}
	h.Broadcast("internal", "clientSessionRevoked", []byte(`{"userId":"alice","sessionId":"a"}`))
	go verify()
	close(release)
	for range 2 {
		if got := <-result; !got.Revoked || got.OK {
			t.Fatalf("stale identity after revocation: %+v", got)
		}
	}
	h.RedisState(false)
	if got, _ := h.auth.verify(ctx, creds); got.status != 503 {
		t.Fatalf("authenticated while disconnected from Redis: %+v", got)
	}
}
