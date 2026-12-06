// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ws

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"net/http/httptest"
	"testing"
	"time"
)

func masked(fin bool, op byte, data []byte) []byte {
	if fin {
		op |= 128
	}
	b := []byte{op}
	switch {
	case len(data) < 126:
		b = append(b, 128|byte(len(data)))
	case len(data) <= 65535:
		b = binary.BigEndian.AppendUint16(append(b, 254), uint16(len(data)))
	default:
		b = binary.BigEndian.AppendUint64(append(b, 255), uint64(len(data)))
	}
	key := []byte{3, 2, 1, 7}
	b = append(b, key...)
	for i, v := range data {
		b = append(b, v^key[i%4])
	}
	return b
}

func socket(t *testing.T) (*Conn, net.Conn) {
	t.Helper()
	a, b := net.Pipe()
	t.Cleanup(func() {
		a.Close()
		b.Close()
	})
	b.SetDeadline(time.Now().Add(3 * time.Second))
	return &Conn{Conn: a, reader: bufio.NewReader(a)}, b
}

func TestFrames(t *testing.T) {
	for _, n := range []int{0, 125, 126, 65535, 65536} {
		c, peer := socket(t)
		payload := bytes.Repeat([]byte("a"), n)
		go peer.Write(masked(true, Text, payload))
		kind, data, err := c.ReadMessage()
		if err != nil || kind != Text || !bytes.Equal(data, payload) {
			t.Fatal(n, err)
		}
		go c.WriteFrame(Binary, data)
		wire := make([]byte, len(masked(true, Binary, data))-4)
		if _, err = io.ReadFull(peer, wire); err != nil || wire[0] != 130 || wire[1]&128 != 0 || !bytes.Equal(wire[len(wire)-n:], data) {
			t.Fatal(n, err)
		}
	}
}

func TestFragmentWithPing(t *testing.T) {
	c, p := socket(t)
	go func() {
		p.Write(masked(false, Text, []byte("one")))
		p.Write(masked(true, Ping, []byte("p")))
		var pong [3]byte
		if _, err := io.ReadFull(p, pong[:]); err != nil || pong != [3]byte{138, 1, 'p'} {
			p.Close()
			return
		}
		p.Write(masked(true, 0, []byte("two")))
	}()
	_, data, err := c.ReadMessage()
	if err != nil || string(data) != "onetwo" {
		t.Fatal(string(data), err)
	}
}

func TestProtocolClose(t *testing.T) {
	for _, tc := range []struct {
		frame []byte
		code  uint16
	}{
		{[]byte{129, 0}, 1002}, {[]byte{192, 128}, 1002}, {[]byte{0x80, 128}, 1002}, {[]byte{9, 128}, 1002}, {[]byte{129, 254, 0, 1}, 1002}, {[]byte{129, 255, 0, 0, 0, 0, 0, 1, 0, 1}, 1009}, {masked(true, Text, []byte{255}), 1007}, {masked(true, Close, []byte{3, 237}), 1002}, {masked(true, Close, []byte{3, 232}), 1000}, {append(masked(false, Binary, make([]byte, Max)), 0x80, 129), 1009},
	} {
		c, p := socket(t)
		go func() {
			p.Write(tc.frame)
		}()
		done := make(chan error, 1)
		go func() {
			_, _, err := c.ReadMessage()
			done <- err
		}()
		var close [4]byte
		if _, err := io.ReadFull(p, close[:]); err != nil || close[0] != 136 || binary.BigEndian.Uint16(close[2:]) != tc.code {
			t.Fatal(tc.code, close, err)
		}
		if <-done == nil {
			t.Fatal("expected close")
		}
	}
}

func TestUpgradeValidation(t *testing.T) {
	r := httptest.NewRequest("GET", "/streaming", nil)
	w := httptest.NewRecorder()
	Upgrade(w, r)
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
	r.Header.Set("Connection", "keep-alive, Upgrade")
	r.Header.Set("Upgrade", "websocket")
	w = httptest.NewRecorder()
	Upgrade(w, r)
	if w.Code != 426 || w.Header().Get("Sec-WebSocket-Version") != "13" {
		t.Fatal(w.Code)
	}
}
