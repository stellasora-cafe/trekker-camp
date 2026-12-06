// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package dispatcher

import (
	"bytes"
	"camp/realtime/internal/ssrf"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type job struct {
	url     string
	payload []byte
	headers http.Header
}

type Pool struct {
	policy                 ssrf.Policy
	client                 *http.Client
	queue                  chan job
	ctx                    context.Context
	cancel                 context.CancelFunc
	mu                     sync.Mutex
	closed                 bool
	done                   chan struct{}
	accepted, sent, failed atomic.Uint64
	delay                  time.Duration
}

func New(workers, capacity int, p ssrf.Policy) *Pool {
	ctx, cancel := context.WithCancel(context.Background())
	pool := &Pool{policy: p, client: p.Client(), queue: make(chan job, capacity), ctx: ctx, cancel: cancel, done: make(chan struct{}), delay: 250 * time.Millisecond}
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range pool.queue {
				if pool.deliver(j) {
					pool.sent.Add(1)
				} else {
					pool.failed.Add(1)
				}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(pool.done)
	}()
	return pool
}

func (p *Pool) Stats() map[string]any {
	return map[string]any{"queued": len(p.queue), "accepted": p.accepted.Load(), "sent": p.sent.Load(), "failed": p.failed.Load()}
}

func (p *Pool) Close(ctx context.Context) {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		close(p.queue)
	}
	p.mu.Unlock()
	select {
	case <-p.done:
	case <-ctx.Done():
		p.cancel()
		<-p.done
	}
	p.cancel()
	p.client.CloseIdleConnections()
}

func (p *Pool) deliver(j job) bool {
	for attempt := 0; attempt < 3 && p.ctx.Err() == nil; attempt++ {
		req, err := http.NewRequestWithContext(p.ctx, "POST", j.url, bytes.NewReader(j.payload))
		if err != nil {
			return false
		}
		req.Header = j.headers.Clone()
		res, err := p.client.Do(req)
		if err == nil {
			io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
			res.Body.Close()
			if res.StatusCode < 500 {
				return res.StatusCode/100 == 2
			}
		}
		if attempt < 2 {
			select {
			case <-p.ctx.Done():
				return false
			case <-time.After(p.delay << attempt):
			}
		}
	}
	return false
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		http.Error(w, "invalid JSON", 400)
		return false
	}
	return true
}

func (p *Pool) enqueue(w http.ResponseWriter, r *http.Request, j job) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if p.policy.Validate(ctx, j.url) != nil {
		http.Error(w, "invalid destination", 400)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		http.Error(w, "shutting down", 503)
		return
	}
	select {
	case p.queue <- j:
		p.accepted.Add(1)
		w.WriteHeader(202)
	default:
		http.Error(w, "queue full", 429)
	}
}

type event struct {
	EventID string          `json:"eventId"`
	Type    string          `json:"type"`
	Body    json.RawMessage `json:"body"`
}

func (p *Pool) Webhook(w http.ResponseWriter, r *http.Request) {
	var input struct {
		URL, Secret string
		event
	}
	if !decode(w, r, &input) {
		return
	}
	if input.EventID == "" || input.Type == "" || len(input.Body) == 0 || strings.ContainsAny(input.Secret, "\r\n") {
		http.Error(w, "invalid event", 400)
		return
	}
	payload, err := json.Marshal(input.event)
	if err != nil {
		http.Error(w, "invalid body", 400)
		return
	}
	mac := hmac.New(sha256.New, []byte(input.Secret))
	mac.Write(payload)
	headers := make(http.Header)
	headers.Set("Content-Type", "application/json")
	headers.Set("X-Misskey-Hook-Secret", input.Secret)
	headers.Set("X-Misskey-Hook-Signature", hex.EncodeToString(mac.Sum(nil)))
	p.enqueue(w, r, job{input.URL, payload, headers})
}

// Push forwards RFC 8188 ciphertext and origin-bound VAPID authorization prepared by the producer.
func (p *Pool) Push(w http.ResponseWriter, r *http.Request) {
	var input struct {
		URL, Authorization string
		Payload            []byte
		TTL                int
	}
	if !decode(w, r, &input) {
		return
	}
	if len(input.Payload) == 0 || input.TTL < 0 || !strings.HasPrefix(input.Authorization, "vapid ") || strings.ContainsAny(input.Authorization, "\r\n") {
		http.Error(w, "invalid push", 400)
		return
	}
	headers := make(http.Header)
	headers.Set("Content-Type", "application/octet-stream")
	headers.Set("Content-Encoding", "aes128gcm")
	headers.Set("Authorization", input.Authorization)
	headers.Set("TTL", strconv.Itoa(input.TTL))
	p.enqueue(w, r, job{input.URL, input.Payload, headers})
}
