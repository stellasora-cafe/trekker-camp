// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package redispubsub

import (
	"bufio"
	"camp/realtime/internal/hub"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRedisToWebSocketAndReconnect(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	h := hub.New(nil)
	srv := httptest.NewServer(h)
	defer srv.Close()
	defer h.Close()
	c, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprint(c, "GET /streaming HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n")
	reader := bufio.NewReader(c)
	resp, err := http.ReadResponse(reader, nil)
	if err != nil || resp.StatusCode != 101 || resp.Header.Get("Sec-WebSocket-Accept") != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatal(resp, err)
	}
	send := func(s string) {
		t.Helper()
		frame := append([]byte{129, 128 | byte(len(s)), 0, 0, 0, 0}, s...)
		if _, err := c.Write(frame); err != nil {
			t.Fatal(err)
		}
	}
	read := func() string {
		t.Helper()
		var hdr [2]byte
		if _, err := io.ReadFull(reader, hdr[:]); err != nil || hdr[0] != 129 || hdr[1] > 125 {
			t.Fatal(hdr, err)
		}
		data := make([]byte, hdr[1])
		if _, err := io.ReadFull(reader, data); err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	send(`{"type":"connect","body":{"id":"s","channel":"broadcast","params":{}}}`)
	send(`{"type":"ping"}`)
	if read() != `{"type":"pong"}` {
		t.Fatal("ping")
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	bridge := Bridge{Addr: listener.Addr().String(), Password: "pass", Channel: "camp.test", Broadcast: h.Broadcast}
	go func() {
		defer close(done)
		bridge.Run(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()
	for range 2 {
		listener.(*net.TCPListener).SetDeadline(time.Now().Add(3 * time.Second))
		conn, err := listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		conn.SetDeadline(time.Now().Add(3 * time.Second))
		r := bufio.NewReader(conn)
		args, err := readArray(r)
		if err != nil || strings.Join(args, " ") != "AUTH pass" {
			t.Fatal(args, err)
		}
		io.WriteString(conn, "+OK\r\n")
		args, err = readArray(r)
		if err != nil || strings.Join(args, " ") != "SUBSCRIBE camp.test" {
			t.Fatal(args, err)
		}
		io.WriteString(conn, "*3\r\n$9\r\nsubscribe\r\n$9\r\ncamp.test\r\n:1\r\n")
		command(conn, "message", "camp.test", `{"channel":"broadcast","message":{"type":"note","body":42}}`)
		if got := read(); !strings.Contains(got, `"body":42`) || !strings.Contains(got, `"id":"s"`) || !bridge.Connected.Load() {
			t.Fatal(got)
		}
		conn.Close()
	}
}

func TestKeepaliveAndCancellation(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	listener.(*net.TCPListener).SetDeadline(time.Now().Add(2 * time.Second))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	b := Bridge{Addr: listener.Addr().String(), Channel: "camp"}
	done := make(chan bool, 1)
	go func() { done <- b.session(ctx, 10*time.Millisecond) }()
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(2 * time.Second))
	r := bufio.NewReader(conn)
	args, err := readArray(r)
	if err != nil || strings.Join(args, " ") != "SUBSCRIBE camp" {
		t.Fatal(args, err)
	}
	io.WriteString(conn, "*3\r\n$9\r\nsubscribe\r\n$4\r\ncamp\r\n:1\r\n")
	const ping = "*1\r\n$4\r\nPING\r\n"
	frame := make([]byte, len(ping))
	if _, err := io.ReadFull(r, frame); err != nil || string(frame) != ping {
		t.Fatal(string(frame), err)
	}
	command(conn, "pong", "")
	cancel()
	select {
	case subscribed := <-done:
		if !subscribed || b.Connected.Load() {
			t.Fatal("unexpected bridge state")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("bridge did not stop")
	}
}

func TestMalformedRESP(t *testing.T) {
	for _, bad := range []string{"*999\r\n", "*2\r\n$-1\r\n", "*2\r\n$99999999\r\n", "*2\r\n$1\r\na!!"} {
		if _, err := readArray(bufio.NewReader(strings.NewReader(bad))); err == nil {
			t.Fatal(bad)
		}
	}
}
