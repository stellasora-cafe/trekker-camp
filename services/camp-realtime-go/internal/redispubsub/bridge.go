// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package redispubsub

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type Bridge struct {
	Addr, Password, Channel string
	Broadcast               func(string, string, json.RawMessage)
	State                   func(bool)
	Connected               atomic.Bool
}

func command(w io.Writer, args ...string) error {
	var b strings.Builder
	fmt.Fprintf(&b, "*%d\r\n", len(args))
	for _, s := range args {
		fmt.Fprintf(&b, "$%d\r\n%s\r\n", len(s), s)
	}
	_, err := io.WriteString(w, b.String())
	return err
}

func line(r *bufio.Reader) (string, error) {
	data, err := r.ReadSlice('\n')
	if err != nil {
		return "", err
	}
	if len(data) < 3 || data[len(data)-2] != '\r' {
		return "", errors.New("bad RESP line")
	}
	return string(data[:len(data)-2]), nil
}

func readArray(r *bufio.Reader) ([]string, error) {
	header, err := line(r)
	if err != nil {
		return nil, err
	}
	if header == "+PONG" {
		return []string{"pong", ""}, nil
	}
	if header != "*2" && header != "*3" {
		return nil, errors.New("unexpected RESP array")
	}
	fields := make([]string, int(header[1]-'0'))
	for i := range fields {
		s, err := line(r)
		if err != nil {
			return nil, err
		}
		if s[0] == ':' {
			fields[i] = s[1:]
			continue
		}
		n, err := strconv.Atoi(s[1:])
		if s[0] != '$' || err != nil || n < 0 {
			return nil, errors.New("invalid bulk size")
		}
		if n > 2<<20 {
			if _, err = io.CopyN(io.Discard, r, int64(n)); err != nil {
				return nil, err
			}
			n = 0
		}
		data := make([]byte, n+2)
		if _, err = io.ReadFull(r, data); err != nil {
			return nil, err
		}
		if string(data[n:]) != "\r\n" {
			return nil, errors.New("bad bulk terminator")
		}
		fields[i] = string(data[:n])
	}
	return fields, nil
}

func (b *Bridge) session(ctx context.Context, heartbeat time.Duration) (subscribed bool) {
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", b.Addr)
	if err != nil {
		return false
	}
	stop := context.AfterFunc(ctx, func() {
		conn.Close()
	})
	defer stop()
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	r := bufio.NewReader(conn)
	if b.Password != "" {
		if command(conn, "AUTH", b.Password) != nil {
			return false
		}
		s, err := line(r)
		if err != nil || s != "+OK" {
			return false
		}
	}
	if command(conn, "SUBSCRIBE", b.Channel) != nil {
		return false
	}
	ack, err := readArray(r)
	if err != nil || len(ack) != 3 || ack[0] != "subscribe" || ack[1] != b.Channel || ack[2] != "1" {
		return false
	}
	_ = conn.SetDeadline(time.Time{})
	b.setConnected(true)
	done := make(chan struct{})
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		tick := time.NewTicker(heartbeat)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
				if command(conn, "PING") != nil {
					conn.Close()
					return
				}
			}
		}
	}()
	defer func() {
		b.setConnected(false)
		close(done)
		conn.Close()
		<-exited
	}()
	for {
		conn.SetReadDeadline(time.Now().Add(90 * time.Second))
		fields, err := readArray(r)
		if err != nil {
			return true
		}
		if len(fields) != 3 || fields[0] != "message" || fields[1] != b.Channel {
			continue
		}
		var e struct {
			Channel string
			Message json.RawMessage
		}
		if json.Unmarshal([]byte(fields[2]), &e) != nil || e.Channel == "" {
			continue
		}
		var msg struct {
			Type string
			Body json.RawMessage
		}
		if json.Unmarshal(e.Message, &msg) != nil {
			continue
		}
		if msg.Type != "" {
			b.Broadcast(e.Channel, msg.Type, msg.Body)
		} else if e.Channel == "notesStream" {
			b.Broadcast(e.Channel, "note", e.Message)
		}
	}
}

func (b *Bridge) setConnected(connected bool) {
	if b.State != nil {
		b.State(connected)
	}
	b.Connected.Store(connected)
}

func (b *Bridge) Run(ctx context.Context) {
	delay := 100 * time.Millisecond
	for ctx.Err() == nil {
		if b.session(ctx, 30*time.Second) {
			delay = 100 * time.Millisecond
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, 10*time.Second)
	}
}
