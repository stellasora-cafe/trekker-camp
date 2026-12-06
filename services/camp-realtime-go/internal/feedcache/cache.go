// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package feedcache

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"sync"
	"time"
)

type entry struct {
	key, etag, mime string
	data            []byte
	expires         time.Time
}

func (e *entry) size() int {
	return 128 + len(e.key) + len(e.etag) + len(e.mime) + len(e.data)
}

type result struct {
	entry  *entry
	status int
	state  string
}

type flight struct {
	done chan struct{}
	res  result
}

type Cache struct {
	origin               url.URL
	ttl                  time.Duration
	budget               int
	client               *http.Client
	mu                   sync.Mutex
	used                 int
	lru                  list.List
	items                map[string]*list.Element
	flights              map[string]*flight
	hits, misses, stales uint64
}

func New(origin url.URL, ttl time.Duration, budget int) *Cache {
	return &Cache{origin: origin, ttl: ttl, budget: budget, items: make(map[string]*list.Element), flights: make(map[string]*flight), client: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}}
}

func (c *Cache) Stats() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return map[string]any{"entries": len(c.items), "bytes": c.used, "hits": c.hits, "misses": c.misses, "stale": c.stales}
}

func (c *Cache) remove(e *list.Element) {
	item := e.Value.(*entry)
	delete(c.items, item.key)
	c.used -= item.size()
	c.lru.Remove(e)
}

func (c *Cache) load(key string, u url.URL, old *entry) result {
	res, err := c.client.Get(u.String())
	if err != nil || res.StatusCode >= 500 {
		if res != nil {
			res.Body.Close()
		}
		if old != nil && time.Now().Before(old.expires.Add(c.ttl)) {
			return result{old, 200, "STALE"}
		}
		return result{status: 502, state: "MISS"}
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		status := res.StatusCode
		if status < 400 {
			status = 502
		}
		return result{status: status, state: "MISS"}
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, int64(c.budget)+1))
	if err != nil || len(data) > c.budget {
		return result{status: 502, state: "MISS"}
	}
	etag := res.Header.Get("ETag")
	if etag == "" {
		sum := sha256.Sum256(data)
		etag = "\"" + hex.EncodeToString(sum[:]) + "\""
	}
	return result{&entry{key, etag, res.Header.Get("Content-Type"), data, time.Now().Add(c.ttl)}, 200, "MISS"}
}

func (c *Cache) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/feed/")
	if rel == "" || path.Clean(rel) != rel || strings.HasPrefix(rel, "/") || rel == ".." || strings.HasPrefix(rel, "../") {
		http.Error(w, "invalid feed path", 400)
		return
	}
	u := c.origin
	u.Path = path.Join(u.Path, rel)
	u.RawPath = ""
	u.RawQuery = r.URL.RawQuery
	key := u.RequestURI()
	c.mu.Lock()
	var old *entry
	if elem := c.items[key]; elem != nil {
		old = elem.Value.(*entry)
		c.lru.MoveToFront(elem)
		if time.Now().Before(old.expires) {
			c.hits++
			c.mu.Unlock()
			respond(w, r, result{old, 200, "HIT"})
			return
		}
	}
	if f := c.flights[key]; f != nil {
		c.mu.Unlock()
		select {
		case <-r.Context().Done():
			return
		case <-f.done:
			respond(w, r, f.res)
			return
		}
	}
	f := &flight{done: make(chan struct{})}
	c.flights[key] = f
	c.misses++
	c.mu.Unlock()
	out := c.load(key, u, old)
	c.mu.Lock()
	if out.state == "STALE" {
		c.stales++
	} else {
		if elem := c.items[key]; elem != nil {
			c.remove(elem)
		}
		if e := out.entry; e != nil && e.size() <= c.budget {
			for c.used+e.size() > c.budget {
				c.remove(c.lru.Back())
			}
			c.items[key] = c.lru.PushFront(e)
			c.used += e.size()
		}
	}
	f.res = out
	delete(c.flights, key)
	close(f.done)
	c.mu.Unlock()
	respond(w, r, out)
}

func respond(w http.ResponseWriter, r *http.Request, out result) {
	w.Header().Set("X-Cache", out.state)
	e := out.entry
	if e == nil {
		http.Error(w, http.StatusText(out.status), out.status)
		return
	}
	w.Header().Set("ETag", e.etag)
	w.Header().Set("Content-Type", e.mime)
	for _, tag := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		tag = strings.TrimSpace(tag)
		if tag == "*" || strings.TrimPrefix(tag, "W/") == strings.TrimPrefix(e.etag, "W/") {
			w.WriteHeader(304)
			return
		}
	}
	w.Write(e.data)
}
