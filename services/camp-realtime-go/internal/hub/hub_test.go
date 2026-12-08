// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"camp/realtime/internal/ws"
	"encoding/json"
	"net"
	"net/http/httptest"
	"testing"
)

func TestSubscribeReplaceDisconnectAndEviction(t *testing.T) {
	h := New(nil)
	a, b := net.Pipe()
	defer b.Close()
	c := &Client{socket: &ws.Conn{Conn: a}, queue: make(chan []byte, 1), done: make(chan struct{}), subs: make(map[string]string)}
	h.clients[c] = true
	for _, cmd := range []string{`{"type":"connect","body":{"id":"1","channel":"a"}}`, `{"type":"connect","body":{"id":"2","channel":"a"}}`, `{"type":"connect","body":{"id":"2","channel":"b"}}`} {
		h.handle(c, []byte(cmd))
	}
	h.Broadcast("a", "note", nil)
	if len(c.queue) != 0 {
		t.Fatal("old subscription")
	}
	h.Broadcast("b", "note", json.RawMessage("123"))
	var msg struct {
		Body struct {
			ID, Type string
			Body     int
		}
	}
	if json.Unmarshal(<-c.queue, &msg) != nil || msg.Body.ID != "2" || msg.Body.Body != 123 {
		t.Fatal(msg)
	}
	h.handle(c, []byte(`{"type":"disconnect","body":{"id":"2"}}`))
	if _, subs := h.Counts(); subs != 0 {
		t.Fatal(subs)
	}
	h.handle(c, []byte(`{"type":"ping"}`))
	if string(<-c.queue) != `{"type":"pong"}` {
		t.Fatal("missing pong")
	}
	h.handle(c, []byte(`{"type":"ping"}`))
	h.handle(c, []byte(`{"type":"ping"}`))
	if clients, _ := h.Counts(); clients != 0 {
		t.Fatal("slow client retained")
	}
	h.Close()
}

func TestAuth(t *testing.T) {
	h := New(SharedSecret("abc"))
	r := httptest.NewRequest("GET", "/streaming", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	r.Header.Set("Authorization", "Bearer abc")
	if !h.validate(r) {
		t.Fatal("bearer denied")
	}
	r.Header.Del("Authorization")
	r.URL.RawQuery = "i=abc"
	if !h.validate(r) {
		t.Fatal("query denied")
	}
}

func TestBroadcastSharesEncodedFrameWithIndependentBackpressure(t *testing.T) {
	h := New(nil)
	h.EnableClients("", "", true)
	addClient := func() *Client {
		a, b := net.Pipe()
		t.Cleanup(func() { a.Close(); b.Close() })
		c := &Client{socket: &ws.Conn{Conn: a}, queue: make(chan []byte, 1), done: make(chan struct{}), identity: &identity{OK: true}}
		h.clients[c] = true
		h.browserClients[c] = struct{}{}
		return c
	}
	a, b, stalled := addClient(), addClient(), addClient()
	stalled.queue <- []byte("backlogged")
	h.Broadcast("broadcast", "emojiUpdated", json.RawMessage(`{"emojis":[]}`))
	frameA, frameB := <-a.queue, <-b.queue
	if &frameA[0] != &frameB[0] {
		t.Fatal("fanout copied the pre-encoded frame")
	}
	if frameA[0] != 0x81 || int(frameA[1]) != len(frameA)-2 || string(frameA[2:]) != `{"type":"emojiUpdated","body":{"emojis":[]}}` {
		t.Fatalf("unexpected frame: %q", frameA)
	}
	if count, _ := h.Counts(); count != 2 {
		t.Fatal("slow connection was not isolated")
	}
}
