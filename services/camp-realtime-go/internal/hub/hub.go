// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"camp/realtime/internal/ws"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"
)

type Validator func(*http.Request) bool

func SharedSecret(secret string) Validator {
	return func(r *http.Request) bool {
		if secret == "" {
			return true
		}
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			token = r.URL.Query().Get("i")
			if token == "" {
				token = r.URL.Query().Get("token")
			}
		}
		return subtle.ConstantTimeCompare([]byte(token), []byte(secret)) == 1
	}
}

type Client struct {
	socket   *ws.Conn
	queue    chan []byte
	done     chan struct{}
	subs     map[string]string
	identity *identity
	timeline timelineOptions
	terminal []byte
}

type Hub struct {
	mu             sync.Mutex
	clients        map[*Client]bool
	channels       map[string]map[*Client]string
	validate       Validator
	closed         bool
	active         sync.WaitGroup
	auth           *clientAuth
	browserClients map[*Client]struct{}
	byUser         map[string]map[*Client]struct{}
}

func New(v Validator) *Hub {
	return &Hub{clients: make(map[*Client]bool), channels: make(map[string]map[*Client]string), validate: v}
}

func (h *Hub) Counts() (int, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, group := range h.channels {
		n += len(group)
	}
	return len(h.clients), n
}

func (h *Hub) unsubscribe(c *Client, id string) {
	key, ok := c.subs[id]
	if !ok {
		return
	}
	delete(c.subs, id)
	group := h.channels[key]
	delete(group, c)
	if len(group) == 0 {
		delete(h.channels, key)
	}
}

func (h *Hub) drop(c *Client) {
	h.stop(c, nil)
}

func (h *Hub) stop(c *Client, terminal []byte) {
	if !h.clients[c] {
		return
	}
	delete(h.clients, c)
	if c.identity != nil {
		delete(h.browserClients, c)
		user := c.identity.UserID
		delete(h.byUser[user], c)
		if len(h.byUser[user]) == 0 {
			delete(h.byUser, user)
		}
	}
	for id := range c.subs {
		h.unsubscribe(c, id)
	}
	c.terminal = terminal
	close(c.done)
	if terminal == nil {
		c.socket.Close()
	}
}

func (h *Hub) enqueue(c *Client, data []byte) {
	select {
	case c.queue <- data:
	default:
		h.drop(c)
	}
}

type streamEvent struct {
	Type string          `json:"type"`
	Body json.RawMessage `json:"body"`
}

type channelEvent struct {
	Type string `json:"type"`
	Body struct {
		ID string `json:"id"`
		streamEvent
	} `json:"body"`
}

func channelMessage(id, kind string, body json.RawMessage) channelEvent {
	msg := channelEvent{Type: "channel"}
	msg.Body.ID = id
	msg.Body.streamEvent = streamEvent{Type: kind, Body: body}
	return msg
}

func textFrame(value any) []byte {
	data, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	frame, _ := ws.EncodeFrame(ws.Text, data)
	return frame
}

func (h *Hub) enqueueEncoded(c *Client, frame []byte) {
	if frame != nil {
		h.enqueue(c, frame)
	}
}

func closeFrame(code uint16, reason string) []byte {
	frame, _ := ws.EncodeFrame(ws.Close, append(binary.BigEndian.AppendUint16(nil, code), reason...))
	return frame
}

var (
	revokedFrames = append(textFrame(streamEvent{Type: "clientSessionRevoked", Body: json.RawMessage("{}")}), closeFrame(4001, "Client session revoked")...)
	restartFrame  = closeFrame(1012, "Reconnect to refresh stream access")
	shutdownFrame = closeFrame(1001, "")
	pongFrame     = textFrame(streamEvent{Type: "pong", Body: json.RawMessage("{}")})
)

func (h *Hub) Broadcast(channel, kind string, body json.RawMessage) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.clientEvent(channel, kind, body)
	for c, id := range h.channels[channel] {
		if c.identity != nil {
			continue
		}
		data, err := json.Marshal(map[string]any{"type": "channel", "body": map[string]any{"id": id, "type": kind, "body": body}})
		if err == nil && len(data) <= ws.Max {
			h.enqueue(c, data)
		}
	}
}

func (h *Hub) handle(c *Client, data []byte) {
	var cmd struct {
		Type string
		Body struct {
			ID, Channel  string
			Pong, Params json.RawMessage
		}
	}
	if json.Unmarshal(data, &cmd) != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.clients[c] {
		return
	}
	id, key := cmd.Body.ID, cmd.Body.Channel
	switch cmd.Type {
	case "ping":
		if c.identity != nil {
			h.enqueueEncoded(c, pongFrame)
			return
		}
		h.enqueue(c, []byte(`{"type":"pong"}`))
	case "disconnect":
		h.unsubscribe(c, id)
	case "connect":
		if c.identity != nil {
			key = clientChannel(c, key)
		}
		if id == "" || key == "" || len(id) > 256 || len(key) > 512 {
			return
		}
		var timeline timelineOptions
		if c.identity != nil && key == "localTimeline" && len(cmd.Body.Params) != 0 && json.Unmarshal(cmd.Body.Params, &timeline) != nil {
			return
		}
		h.unsubscribe(c, id)
		if old, ok := h.channels[key][c]; ok {
			h.unsubscribe(c, old)
		}
		if len(c.subs) >= 256 {
			h.drop(c)
			return
		}
		if h.channels[key] == nil {
			h.channels[key] = make(map[*Client]string)
		}
		h.channels[key][c] = id
		c.subs[id] = key
		if c.identity != nil {
			if key == "localTimeline" {
				c.timeline = timeline
			}
			if string(cmd.Body.Pong) == "true" {
				h.enqueueEncoded(c, textFrame(map[string]any{"type": "connected", "body": map[string]string{"id": id}}))
			}
		}
	}
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.validate != nil && !h.validate(r) {
		http.Error(w, "unauthorized", 401)
		return
	}
	h.serve(w, r, nil, authResult{}, 0, clientCredentials{})
}

func (h *Hub) ServeClientHTTP(w http.ResponseWriter, r *http.Request) {
	credentials, ok := parseCredentials(r)
	if !ok {
		http.Error(w, "unauthorized", 401)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	result, generation := h.auth.verify(ctx, credentials)
	if result.status != 0 {
		w.Header().Set("Cache-Control", "no-store")
		if result.status == 426 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(426)
			w.Write(result.body)
		} else {
			http.Error(w, http.StatusText(result.status), result.status)
		}
		return
	}
	h.serve(w, r, ctx, result, generation, credentials)
}

func (h *Hub) serve(w http.ResponseWriter, r *http.Request, authContext context.Context, result authResult, generation uint64, credentials clientCredentials) {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		http.Error(w, "shutting down", 503)
		return
	}
	h.active.Add(1)
	h.mu.Unlock()
	defer h.active.Done()
	socket, err := ws.Upgrade(w, r)
	if err != nil {
		return
	}
	c := &Client{socket: socket, subs: make(map[string]string), queue: make(chan []byte, 128), done: make(chan struct{})}
	h.mu.Lock()
	if authContext != nil {
		for !h.closed && result.status == 0 && !result.Revoked && !h.auth.current(generation) {
			h.mu.Unlock()
			result, generation = h.auth.verify(authContext, credentials)
			h.mu.Lock()
		}
		if result.Revoked || result.status != 0 {
			h.mu.Unlock()
			defer socket.Close()
			if result.Revoked {
				socket.WriteTerminal(revokedFrames)
			} else {
				socket.WriteTerminal(restartFrame)
			}
			return
		}
		c.identity = &result.identity
	}
	if h.closed {
		h.mu.Unlock()
		socket.Close()
		return
	}
	h.clients[c] = true
	if c.identity != nil {
		h.browserClients[c] = struct{}{}
		if c.identity.UserID != "" {
			if h.byUser[c.identity.UserID] == nil {
				h.byUser[c.identity.UserID] = make(map[*Client]struct{})
			}
			h.byUser[c.identity.UserID][c] = struct{}{}
		}
	}
	h.mu.Unlock()
	written := make(chan struct{})
	go func() {
		defer close(written)
		defer socket.Close()
		tick := time.NewTicker(30 * time.Second)
		defer tick.Stop()
		for {
			// A terminal event takes priority over queued fanout.
			select {
			case <-c.done:
				if c.terminal != nil {
					socket.WriteTerminal(c.terminal)
				}
				return
			default:
			}
			select {
			case <-c.done:
				continue
			case data := <-c.queue:
				var err error
				if c.identity != nil {
					err = socket.WriteEncoded(data)
				} else {
					err = socket.WriteFrame(ws.Text, data)
				}
				if err != nil {
					return
				}
			case <-tick.C:
				if socket.WriteFrame(ws.Ping, nil) != nil {
					return
				}
			}
		}
	}()
	for {
		kind, data, err := socket.ReadMessage()
		if err != nil {
			break
		}
		if kind != ws.Text {
			socket.WriteFrame(ws.Close, []byte{3, 235})
			break
		}
		h.handle(c, data)
	}
	h.mu.Lock()
	h.drop(c)
	h.mu.Unlock()
	<-written
}

func (h *Hub) Close() {
	h.mu.Lock()
	if !h.closed {
		h.closed = true
		for c := range h.clients {
			h.stop(c, shutdownFrame)
		}
	}
	h.mu.Unlock()
	h.active.Wait()
	if h.auth != nil {
		h.auth.http.CloseIdleConnections()
	}
}
