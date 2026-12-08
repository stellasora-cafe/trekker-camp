// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ws

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const Max = 64 << 10
const MaxClientPayload = 1 << 20

const (
	Text   = 1
	Binary = 2
	Close  = 8
	Ping   = 9
	Pong   = 10
)

type Conn struct {
	net.Conn
	reader  *bufio.Reader
	writer  sync.Mutex
	closing bool
}

func token(h http.Header, key, value string) bool {
	for _, line := range h.Values(key) {
		for _, t := range strings.Split(line, ",") {
			if strings.EqualFold(strings.TrimSpace(t), value) {
				return true
			}
		}
	}
	return false
}

func Upgrade(w http.ResponseWriter, r *http.Request) (*Conn, error) {
	fail := func(status int) (*Conn, error) {
		msg := http.StatusText(status)
		http.Error(w, msg, status)
		return nil, errors.New(msg)
	}
	if r.Method != "GET" || r.ProtoMajor != 1 || r.ProtoMinor < 1 || !token(r.Header, "Connection", "upgrade") || !token(r.Header, "Upgrade", "websocket") {
		return fail(400)
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		u, err := url.Parse(origin)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || !strings.EqualFold(u.Host, r.Host) {
			return fail(403)
		}
	}
	if r.Header.Get("Sec-WebSocket-Version") != "13" {
		w.Header().Set("Sec-WebSocket-Version", "13")
		return fail(426)
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	raw, err := base64.StdEncoding.DecodeString(key)
	if len(r.Header.Values("Sec-WebSocket-Key")) != 1 || err != nil || len(raw) != 16 {
		return fail(400)
	}
	sock, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return fail(500)
	}
	hash := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	sock.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, err = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " + base64.StdEncoding.EncodeToString(hash[:]) + "\r\n\r\n")
	if err == nil {
		err = rw.Flush()
	}
	if err != nil {
		sock.Close()
		return nil, err
	}
	_ = sock.SetDeadline(time.Time{})
	return &Conn{Conn: sock, reader: rw.Reader}, nil
}

func (c *Conn) WriteFrame(op byte, data []byte) error {
	if len(data) > Max {
		return errors.New("frame too large")
	}
	frame, err := EncodeFrame(op, data)
	if err != nil {
		return err
	}
	return c.writeEncoded(frame, op == Close)
}

// EncodeFrame produces an immutable unmasked server frame that can be shared
// by all connections receiving the same message.
func EncodeFrame(op byte, data []byte) ([]byte, error) {
	if len(data) > MaxClientPayload || (op >= 8 && len(data) > 125) {
		return nil, errors.New("frame too large")
	}
	frame := make([]byte, 0, 10+len(data))
	frame = append(frame, 0x80|op)
	switch {
	case len(data) < 126:
		frame = append(frame, byte(len(data)))
	case len(data) <= 65535:
		frame = binary.BigEndian.AppendUint16(append(frame, 126), uint16(len(data)))
	default:
		frame = binary.BigEndian.AppendUint64(append(frame, 127), uint64(len(data)))
	}
	return append(frame, data...), nil
}

func (c *Conn) WriteEncoded(frame []byte) error {
	return c.writeEncoded(frame, frame[0]&15 == Close)
}

// WriteTerminal sends a close frame, optionally preceded by a final data frame.
func (c *Conn) WriteTerminal(frames []byte) error {
	return c.writeEncoded(frames, true)
}

func (c *Conn) writeEncoded(frame []byte, closing bool) error {
	c.writer.Lock()
	defer c.writer.Unlock()
	if c.closing {
		return net.ErrClosed
	}
	if closing {
		c.closing = true
	}
	c.SetWriteDeadline(time.Now().Add(5 * time.Second))
	_, err := c.Write(frame)
	return err
}

func (c *Conn) reject(code uint16) error {
	c.WriteFrame(Close, binary.BigEndian.AppendUint16(nil, code))
	return errors.New("invalid websocket message")
}

func validCode(code uint16) bool {
	return (code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006) || (code >= 3000 && code < 5000)
}

// ReadMessage handles interleaved control frames and refreshes the heartbeat on each received frame.
func (c *Conn) ReadMessage() (byte, []byte, error) {
	var message []byte
	var kind byte
	for {
		c.SetReadDeadline(time.Now().Add(90 * time.Second))
		var h [2]byte
		if _, err := io.ReadFull(c.reader, h[:]); err != nil {
			return 0, nil, err
		}
		op := h[0] & 15
		fin := h[0]&128 != 0
		size := uint64(h[1] & 127)
		if h[0]&0x70 != 0 || h[1]&128 == 0 || (op >= 3 && op < 8) || op > 10 || (op >= 8 && (!fin || size > 125)) || (op < 8 && ((kind == 0) == (op == 0))) {
			return 0, nil, c.reject(1002)
		}
		if size >= 126 {
			var ext [8]byte
			n := 2
			if size == 127 {
				n = 8
			}
			if _, err := io.ReadFull(c.reader, ext[8-n:]); err != nil {
				return 0, nil, err
			}
			size = binary.BigEndian.Uint64(ext[:])
			if size < 126 || (n == 8 && (size <= 65535 || size>>63 != 0)) {
				return 0, nil, c.reject(1002)
			}
		}
		if size > Max || (op < 8 && size+uint64(len(message)) > Max) {
			return 0, nil, c.reject(1009)
		}
		var mask [4]byte
		if _, err := io.ReadFull(c.reader, mask[:]); err != nil {
			return 0, nil, err
		}
		payload := make([]byte, int(size))
		if _, err := io.ReadFull(c.reader, payload); err != nil {
			return 0, nil, err
		}
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
		switch op {
		case Ping:
			if err := c.WriteFrame(Pong, payload); err != nil {
				return 0, nil, err
			}
			continue
		case Pong:
			continue
		case Close:
			if len(payload) == 1 || (len(payload) >= 2 && !validCode(binary.BigEndian.Uint16(payload))) {
				return 0, nil, c.reject(1002)
			}
			if len(payload) > 2 && !utf8.Valid(payload[2:]) {
				return 0, nil, c.reject(1007)
			}
			c.WriteFrame(Close, payload)
			return 0, nil, io.EOF
		case Text, Binary:
			kind = op
		}
		message = append(message, payload...)
		if fin {
			if kind == Text && !utf8.Valid(message) {
				return 0, nil, c.reject(1007)
			}
			return kind, message, nil
		}
	}
}
