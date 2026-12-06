// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ratelimit

import (
	"container/list"
	"hash/maphash"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"
)

type bucket struct {
	key    string
	tokens float64
	last   time.Time
	limit  int
	window time.Duration
}

type shard struct {
	sync.Mutex
	keys  map[string]*list.Element
	order list.List
	cap   int
}

type Limiter struct {
	shards [64]shard
	seed   maphash.Seed
	stop   chan struct{}
	done   chan struct{}
	once   sync.Once
}

func New(maxKeys int) *Limiter {
	if maxKeys < 64 {
		panic("rate limiter requires at least 64 keys")
	}
	l := &Limiter{seed: maphash.MakeSeed(), stop: make(chan struct{}), done: make(chan struct{})}
	for i := range l.shards {
		s := &l.shards[i]
		s.cap = maxKeys / 64
		if i < maxKeys%64 {
			s.cap++
		}
		s.keys = make(map[string]*list.Element)
	}
	go func() {
		defer close(l.done)
		tick := time.NewTicker(time.Minute)
		defer tick.Stop()
		for {
			select {
			case <-l.stop:
				return
			case now := <-tick.C:
				l.clean(now)
			}
		}
	}()
	return l
}

func (l *Limiter) Close() {
	l.once.Do(func() {
		close(l.stop)
	})
	<-l.done
}

func (s *shard) remove(e *list.Element) {
	delete(s.keys, e.Value.(*bucket).key)
	s.order.Remove(e)
}

func (l *Limiter) clean(now time.Time) {
	for i := range l.shards {
		s := &l.shards[i]
		s.Lock()
		for _, e := range s.keys {
			b := e.Value.(*bucket)
			if now.Sub(b.last) >= b.window {
				s.remove(e)
			}
		}
		s.Unlock()
	}
}

func (l *Limiter) Count() int {
	n := 0
	for i := range l.shards {
		s := &l.shards[i]
		s.Lock()
		n += len(s.keys)
		s.Unlock()
	}
	return n
}

type Policy struct {
	Limit, Cost int
	Window      time.Duration
}

func (p Policy) valid() bool {
	return p.Limit > 0 && p.Limit <= 1_000_000_000 && p.Cost > 0 && p.Cost <= p.Limit && p.Window > 0 && p.Window <= 24*time.Hour
}

func (l *Limiter) check(w http.ResponseWriter, key string, p Policy) bool {
	if len(key) == 0 || len(key) > 512 || !p.valid() {
		http.Error(w, "invalid rate-limit parameters", 400)
		return false
	}
	s := &l.shards[maphash.String(l.seed, key)%64]
	s.Lock()
	now := time.Now()
	e := s.keys[key]
	if e == nil {
		if len(s.keys) >= s.cap {
			s.remove(s.order.Back())
		}
		e = s.order.PushFront(&bucket{key: key, last: now, tokens: float64(p.Limit), limit: p.Limit, window: p.Window})
		s.keys[key] = e
	}
	b := e.Value.(*bucket)
	s.order.MoveToFront(e)
	b.tokens = min(float64(b.limit), b.tokens+now.Sub(b.last).Seconds()*float64(b.limit)/b.window.Seconds())
	b.tokens = min(float64(p.Limit), b.tokens)
	b.limit = p.Limit
	b.window = p.Window
	b.last = now
	allowed := b.tokens >= float64(p.Cost)
	if allowed {
		b.tokens -= float64(p.Cost)
	}
	remaining := int(b.tokens)
	wait := int(math.Ceil((float64(p.Cost) - b.tokens) * p.Window.Seconds() / float64(p.Limit)))
	s.Unlock()
	w.Header().Set("X-RateLimit-Limit", strconv.Itoa(p.Limit))
	w.Header().Set("X-RateLimit-Remaining", strconv.Itoa(remaining))
	if !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(max(wait, 1)))
		http.Error(w, "rate limited", 429)
	}
	return allowed
}

func (l *Limiter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	seconds, _ := strconv.Atoi(q.Get("window"))
	cost := 1
	if q.Has("cost") {
		cost, _ = strconv.Atoi(q.Get("cost"))
	}
	if seconds < 1 || seconds > 86400 {
		http.Error(w, "invalid window", 400)
		return
	}
	if l.check(w, q.Get("key"), Policy{limit, cost, time.Duration(seconds) * time.Second}) {
		w.WriteHeader(200)
	}
}

func (l *Limiter) Middleware(p Policy, key func(*http.Request) string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if l.check(w, key(r), p) {
			next.ServeHTTP(w, r)
		}
	})
}
