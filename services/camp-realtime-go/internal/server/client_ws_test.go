// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type testSocket struct {
	net.Conn
	in *bufio.Reader
}

func dialTestSocket(t *testing.T, host, path, headers string, status int) *testSocket {
	t.Helper()
	conn, err := net.DialTimeout("tcp", host, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n%s\r\n", path, host, headers)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != status {
		t.Fatalf("wanted %d, got %v (%v)", status, response, err)
	}
	if status != 101 {
		response.Body.Close()
		conn.Close()
		return nil
	}
	return &testSocket{Conn: conn, in: reader}
}

func (s *testSocket) frame(t *testing.T) (byte, string) {
	t.Helper()
	s.SetReadDeadline(time.Now().Add(2 * time.Second))
	var header [2]byte
	if _, err := io.ReadFull(s.in, header[:]); err != nil {
		t.Fatal(err)
	}
	size := int(header[1])
	if size == 126 {
		if err := binary.Read(s.in, binary.BigEndian, &header); err != nil {
			t.Fatal(err)
		}
		size = int(binary.BigEndian.Uint16(header[:]))
		return s.readBody(t, 1, size)
	}
	return s.readBody(t, header[0]&15, size)
}

func (s *testSocket) readBody(t *testing.T, op byte, size int) (byte, string) {
	t.Helper()
	body := make([]byte, size)
	if _, err := io.ReadFull(s.in, body); err != nil {
		t.Fatal(err)
	}
	return op, string(body)
}

func (s *testSocket) text(t *testing.T, expected string) {
	t.Helper()
	op, data := s.frame(t)
	if op != 1 || data != expected {
		t.Fatalf("expected text %s, got %d %s", expected, op, data)
	}
}

func (s *testSocket) revoke(t *testing.T) {
	t.Helper()
	s.text(t, `{"type":"clientSessionRevoked","body":{}}`)
	op, body := s.frame(t)
	if op != 8 || len(body) < 2 || binary.BigEndian.Uint16([]byte(body[:2])) != 4001 {
		t.Fatalf("expected close 4001, got %d %q", op, body)
	}
}

func (s *testSocket) send(t *testing.T, message string) {
	t.Helper()
	mask := [4]byte{1, 2, 3, 4}
	var frame []byte
	if len(message) < 126 {
		frame = []byte{0x81, 0x80 | byte(len(message))}
	} else {
		frame = binary.BigEndian.AppendUint16([]byte{0x81, 0x80 | 126}, uint16(len(message)))
	}
	frame = append(frame, mask[:]...)
	for i := range len(message) {
		frame = append(frame, message[i]^mask[i%4])
	}
	if _, err := s.Write(frame); err != nil {
		t.Fatal(err)
	}
}

func (s *testSocket) sync(t *testing.T) {
	t.Helper()
	s.send(t, `{"type":"ping"}`)
	s.text(t, `{"type":"pong","body":{}}`)
}

func testGateway(t *testing.T, cfg Config) (*Server, string) {
	t.Helper()
	cfg.Workers, cfg.Queue = 1, 8
	s := New(cfg)
	httpServer := httptest.NewServer(s.HTTP.Handler)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			t.Error(err)
		}
		httpServer.Close()
	})
	return s, httpServer.Listener.Addr().String()
}

func TestClientGatewayChannelsAndAuth(t *testing.T) {
	var authCalls atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("X-Camp-Internal-Secret") != "internal" {
			t.Error("missing auth bridge credentials")
		}
		authCalls.Add(1)
		var req struct {
			Token, Protocol string
			ClientAPI       bool
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		switch req.Token {
		case "":
			if req.ClientAPI {
				t.Error("unexpected desktop guest")
			}
			io.WriteString(w, `{"ok":true,"canLtl":true}`)
		case "cs_alice":
			io.WriteString(w, `{"ok":true,"userId":"alice","sessionId":"a","canLtl":true,"blockedBy":["blocker"]}`)
		case "cs_bob":
			if !req.ClientAPI || req.Protocol != "desktop-v1" {
				t.Error("desktop protocol not forwarded")
			}
			io.WriteString(w, `{"ok":true,"userId":"bob","sessionId":"b","canLtl":false}`)
		case "cs_revoked":
			io.WriteString(w, `{"ok":false,"revoked":true}`)
		case "cs_suspended":
			io.WriteString(w, `{"ok":false,"suspended":true}`)
		default:
			io.WriteString(w, `{"ok":false}`)
		}
	}))
	t.Cleanup(backend.Close)
	s, host := testGateway(t, Config{Secret: "raw", AuthURL: backend.URL, InternalSecret: "internal"})
	s.hub.RedisState(true)
	dialTestSocket(t, host, "/streaming?i=invalid&client=web-v1", "", 401)
	dialTestSocket(t, host, "/streaming?i=cs_suspended&client=web-v1", "", 403)
	dialTestSocket(t, host, "/streaming?i=cs_alice&client=third-party-v1", "", 401)
	dialTestSocket(t, host, "/streaming?i=cs_revoked&client=web-v1", "", 101).revoke(t)
	guest := dialTestSocket(t, host, "/client-ws", "", 101)
	alice := dialTestSocket(t, host, "/streaming?client=web-v1", "Authorization: Bearer cs_alice\r\n", 101)
	bob := dialTestSocket(t, host, "/client-streaming?i=cs_bob", "X-Camp-Client: desktop-v1\r\n", 101)
	raw := dialTestSocket(t, host, "/streaming?token=raw", "", 101)
	cached := dialTestSocket(t, host, "/streaming?client=web-v1&i=cs_alice", "", 101)
	cached.Close()
	if n := authCalls.Load(); n != 6 {
		t.Fatalf("unexpected auth calls: %d", n)
	}
	for _, peer := range []*testSocket{alice, bob, guest} {
		peer.send(t, `{"type":"connect","body":{"channel":"main","id":"m","params":{"userId":"alice"}}}`)
		peer.send(t, `{"type":"connect","body":{"channel":"localTimeline","id":"l","params":{"withFiles":true}}}`)
		for _, denied := range []string{"mainStream:alice", "mainStream:bob", "chatRoom", "chatUser", "heartlink", "admin", "globalTimeline", "roleTimeline", "channel", "internal", "broadcast", "notesStream"} {
			peer.send(t, fmt.Sprintf(`{"type":"connect","body":{"channel":%q,"id":"forbidden"}}`, denied))
		}
		peer.sync(t)
	}
	raw.send(t, `{"type":"connect","body":{"channel":"chatRoomStream:trusted","id":"raw"}}`)
	raw.send(t, `{"type":"ping"}`)
	raw.text(t, `{"type":"pong"}`)
	s.hub.Broadcast("chatRoomStream:trusted", "message", json.RawMessage(`{}`))
	raw.text(t, `{"body":{"body":{},"id":"raw","type":"message"},"type":"channel"}`)
	s.hub.Broadcast("mainStream:alice", "followed", json.RawMessage(`"a"`))
	s.hub.Broadcast("mainStream:bob", "followed", json.RawMessage(`"b"`))
	s.hub.Broadcast("mainStream:alice", "heartlinkVaultUpdated", json.RawMessage(`{"objectId":"hidden"}`))
	s.hub.Broadcast("mainStream:bob", "newChatMessage", json.RawMessage(`{"toRoomId":"hidden"}`))
	s.hub.Broadcast("notesStream", "note", json.RawMessage(`{"userId":"a","user":{"id":"a","host":null},"visibility":"followers","fileIds":["1"]}`))
	s.hub.Broadcast("localTimeline", "note", json.RawMessage(`{"userId":"a","user":{"id":"a","host":null},"visibility":"public","fileIds":["1"],"renote":{"userId":"b","user":{"id":"b","host":null},"visibility":"specified"}}`))
	public := `{"userId":"a","user":{"id":"a","host":null},"visibility":"public","fileIds":["1"]}`
	s.hub.Broadcast("notesStream", "note", json.RawMessage(public))
	s.hub.Broadcast("broadcast", "emojiAdded", json.RawMessage(`{}`))

	alice.text(t, `{"type":"channel","body":{"id":"m","type":"followed","body":"a"}}`)
	bob.text(t, `{"type":"channel","body":{"id":"m","type":"followed","body":"b"}}`)
	for _, peer := range []*testSocket{alice, guest} {
		peer.text(t, `{"type":"channel","body":{"id":"l","type":"note","body":`+public+`}}`)
	}
	for _, peer := range []*testSocket{alice, bob, guest} {
		peer.text(t, `{"type":"emojiAdded","body":{}}`)
	}
}

func TestExplicitGuestNeverGetsRawAccess(t *testing.T) {
	s, host := testGateway(t, Config{AllowGuest: true})
	guest := dialTestSocket(t, host, "/streaming", "", 101)
	guest.send(t, `{"type":"connect","body":{"channel":"mainStream:alice","id":"raw"}}`)
	guest.sync(t)
	s.hub.Broadcast("mainStream:alice", "follow", json.RawMessage(`{}`))
	s.hub.Broadcast("broadcast", "announcementCreated", json.RawMessage(`{}`))
	guest.text(t, `{"type":"announcementCreated","body":{}}`)
	response, err := http.Get("http://" + host + "/ratelimit/check")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != 404 {
		t.Fatal(response.StatusCode)
	}
}

func TestLiveRedisSessionKick(t *testing.T) {
	redis := os.Getenv("CAMP_TEST_REDIS_ADDR")
	if redis == "" {
		t.Skip("set CAMP_TEST_REDIS_ADDR to exercise a real Redis subscriber")
	}
	redisChannel := fmt.Sprintf("camp-realtime-go-test:%d", time.Now().UnixNano())
	var revoked atomic.Bool
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct{ Token string }
		json.NewDecoder(r.Body).Decode(&request)
		if request.Token == "cs_revoked" && revoked.Load() {
			io.WriteString(w, `{"ok":false,"revoked":true}`)
		} else {
			json.NewEncoder(w).Encode(map[string]any{"ok": true, "userId": "alice", "sessionId": request.Token})
		}
	}))
	t.Cleanup(backend.Close)
	s, host := testGateway(t, Config{AuthURL: backend.URL, InternalSecret: "internal", RedisAddr: redis, RedisChannel: redisChannel})
	for deadline := time.Now().Add(3 * time.Second); !s.bridge.Connected.Load(); {
		if time.Now().After(deadline) {
			t.Fatal("Go Redis bridge did not subscribe")
		}
		time.Sleep(10 * time.Millisecond)
	}
	a := dialTestSocket(t, host, "/streaming?i=cs_revoked&client=web-v1", "", 101)
	b := dialTestSocket(t, host, "/streaming?i=cs_other&client=web-v1", "", 101)
	a.sync(t)
	b.sync(t)
	redisConn, err := net.Dial("tcp", redis)
	if err != nil {
		t.Fatal(err)
	}
	defer redisConn.Close()
	reader := bufio.NewReader(redisConn)
	publish := func(event string) {
		t.Helper()
		fmt.Fprintf(redisConn, "*3\r\n$7\r\nPUBLISH\r\n$%d\r\n%s\r\n$%d\r\n%s\r\n", len(redisChannel), redisChannel, len(event), event)
		if ack, err := reader.ReadString('\n'); err != nil || strings.TrimSpace(ack) != ":1" {
			t.Fatalf("Redis PUBLISH: %s (%v)", ack, err)
		}
	}
	revoked.Store(true)
	publish(`{"channel":"internal","message":{"type":"clientSessionRevoked","body":{"userId":"alice","sessionId":"cs_revoked"}}}`)
	a.revoke(t)
	dialTestSocket(t, host, "/streaming?i=cs_revoked&client=web-v1", "", 101).revoke(t)
	publish(`{"channel":"broadcast","message":{"type":"emojiAdded","body":{}}}`)
	b.text(t, `{"type":"emojiAdded","body":{}}`)
	publish(`{"channel":"internal","message":{"type":"userChangeSuspendedState","body":{"id":"alice","isSuspended":true}}}`)
	op, body := b.frame(t)
	if op != 8 || len(body) < 2 || binary.BigEndian.Uint16([]byte(body[:2])) != 1012 {
		t.Fatalf("expected close 1012, got %d %q", op, body)
	}
}
