// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package cache

import (
	"container/list"
	"sync"
	"sync/atomic"
	"time"
)

// Entry represents a cached immutable HTTP asset payload.
type Entry struct {
	Body        []byte
	ContentType string
	ETag        string
	ExpiresAt   time.Time
}

type lruNode struct {
	key   string
	entry Entry
	size  int64
}

// Stats exposes runtime counters for /healthz observability.
type Stats struct {
	Entries  int   `json:"entries"`
	Bytes    int64 `json:"bytes"`
	MaxBytes int64 `json:"maxBytes"`
	Hits     int64 `json:"hits"`
	Misses   int64 `json:"misses"`
}

// ByteLRU is a thread-safe O(1) LRU cache bounded by total payload bytes and TTL.
type ByteLRU struct {
	mu       sync.Mutex
	maxBytes int64
	curBytes int64
	ttl      time.Duration
	ll       *list.List
	items    map[string]*list.Element
	hits     atomic.Int64
	misses   atomic.Int64
}

func NewByteLRU(maxBytes int64, ttl time.Duration) *ByteLRU {
	if maxBytes < 0 {
		maxBytes = 0
	}
	return &ByteLRU{
		maxBytes: maxBytes,
		ttl:      ttl,
		ll:       list.New(),
		items:    make(map[string]*list.Element),
	}
}

func (c *ByteLRU) Get(key string) (Entry, bool) {
	c.mu.Lock()
	elem, ok := c.items[key]
	if !ok {
		c.mu.Unlock()
		c.misses.Add(1)
		return Entry{}, false
	}
	node := elem.Value.(*lruNode)
	if !node.entry.ExpiresAt.IsZero() && time.Now().After(node.entry.ExpiresAt) {
		c.removeElement(elem)
		c.mu.Unlock()
		c.misses.Add(1)
		return Entry{}, false
	}
	c.ll.MoveToFront(elem)
	entry := node.entry
	c.mu.Unlock()
	c.hits.Add(1)
	return entry, true
}

func (c *ByteLRU) Set(key string, entry Entry) {
	size := int64(len(entry.Body))
	if size <= 0 || size > c.maxBytes {
		return
	}
	if entry.ExpiresAt.IsZero() && c.ttl > 0 {
		entry.ExpiresAt = time.Now().Add(c.ttl)
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	if elem, ok := c.items[key]; ok {
		node := elem.Value.(*lruNode)
		c.curBytes -= node.size
		node.entry = entry
		node.size = size
		c.curBytes += size
		c.ll.MoveToFront(elem)
	} else {
		elem := c.ll.PushFront(&lruNode{
			key:   key,
			entry: entry,
			size:  size,
		})
		c.items[key] = elem
		c.curBytes += size
	}

	for c.curBytes > c.maxBytes {
		tail := c.ll.Back()
		if tail == nil {
			break
		}
		c.removeElement(tail)
	}
}

func (c *ByteLRU) removeElement(elem *list.Element) {
	node := elem.Value.(*lruNode)
	delete(c.items, node.key)
	c.ll.Remove(elem)
	c.curBytes -= node.size
}

func (c *ByteLRU) Stats() Stats {
	c.mu.Lock()
	entries := len(c.items)
	bytes := c.curBytes
	maxBytes := c.maxBytes
	c.mu.Unlock()
	return Stats{
		Entries:  entries,
		Bytes:    bytes,
		MaxBytes: maxBytes,
		Hits:     c.hits.Load(),
		Misses:   c.misses.Load(),
	}
}

type flightCall[T any] struct {
	wg  sync.WaitGroup
	val T
	err error
}

// FlightGroup coalesces concurrent in-flight work for the same key.
type FlightGroup[T any] struct {
	mu    sync.Mutex
	calls map[string]*flightCall[T]
}

func (g *FlightGroup[T]) Do(key string, fn func() (T, error)) (T, error, bool) {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*flightCall[T])
	}
	if existing, ok := g.calls[key]; ok {
		g.mu.Unlock()
		existing.wg.Wait()
		return existing.val, existing.err, true
	}
	call := &flightCall[T]{}
	call.wg.Add(1)
	g.calls[key] = call
	g.mu.Unlock()

	defer func() {
		g.mu.Lock()
		delete(g.calls, key)
		g.mu.Unlock()
		call.wg.Done()
	}()

	call.val, call.err = fn()
	return call.val, call.err, false
}
