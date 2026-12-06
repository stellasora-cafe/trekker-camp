// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"camp/realtime/internal/ws"
	"crypto/subtle"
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
	socket *ws.Conn
	queue  chan []byte
	done   chan struct{}
	subs   map[string]string
}

type Hub struct {
	mu       sync.Mutex
	clients  map[*Client]bool
	channels map[string]map[*Client]string
	validate Validator
	closed   bool
	active   sync.WaitGroup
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
	if !h.clients[c] {
		return
	}
	delete(h.clients, c)
	for id := range c.subs {
		h.unsubscribe(c, id)
	}
	close(c.done)
	c.socket.Close()
}

func (h *Hub) enqueue(c *Client, data []byte) {
	select {
	case c.queue <- data:
	default:
		h.drop(c)
	}
}

func (h *Hub) Broadcast(channel, kind string, body json.RawMessage) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c, id := range h.channels[channel] {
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
			ID, Channel string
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
		h.enqueue(c, []byte(`{"type":"pong"}`))
	case "disconnect":
		h.unsubscribe(c, id)
	case "connect":
		if id == "" || key == "" || len(id) > 256 || len(key) > 512 {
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
	}
}

func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.validate != nil && !h.validate(r) {
		http.Error(w, "unauthorized", 401)
		return
	}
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
	if h.closed {
		h.mu.Unlock()
		socket.Close()
		return
	}
	h.clients[c] = true
	h.mu.Unlock()
	written := make(chan struct{})
	go func() {
		defer close(written)
		defer socket.Close()
		tick := time.NewTicker(30 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-c.done:
				return
			case data := <-c.queue:
				if socket.WriteFrame(ws.Text, data) != nil {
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
			go func() {
				c.socket.WriteFrame(ws.Close, []byte{3, 233})
				c.socket.Close()
			}()
		}
	}
	h.mu.Unlock()
	h.active.Wait()
}
