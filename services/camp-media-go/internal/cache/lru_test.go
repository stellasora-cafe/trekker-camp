// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package cache

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestByteLRU_EvictionAndTTL(t *testing.T) {
	lru := NewByteLRU(10, 50*time.Millisecond)
	lru.Set("a", Entry{Body: []byte("12345")})
	lru.Set("b", Entry{Body: []byte("67890")})

	// Touch "a" so "b" becomes least recently used.
	if _, ok := lru.Get("a"); !ok {
		t.Fatal("expected hit on a")
	}

	lru.Set("c", Entry{Body: []byte("abcde")})

	if _, ok := lru.Get("b"); ok {
		t.Fatal("expected b to be evicted")
	}
	if _, ok := lru.Get("a"); !ok {
		t.Fatal("expected a to remain cached")
	}
	if _, ok := lru.Get("c"); !ok {
		t.Fatal("expected c to be cached")
	}
	if stats := lru.Stats(); stats.Bytes != 10 || stats.Entries != 2 {
		t.Fatalf("unexpected stats: %+v", stats)
	}

	time.Sleep(70 * time.Millisecond)
	if _, ok := lru.Get("a"); ok {
		t.Fatal("expected a to expire after TTL")
	}
}

func TestFlightGroup_DeduplicatesConcurrentWork(t *testing.T) {
	var group FlightGroup[string]
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})

	const workers = 16
	var wg sync.WaitGroup
	wg.Add(workers)
	results := make([]string, workers)

	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			val, err, _ := group.Do("same-key", func() (string, error) {
				if calls.Add(1) == 1 {
					close(started)
				}
				<-release
				return "computed-once", nil
			})
			if err != nil {
				t.Errorf("unexpected error: %v", err)
			}
			results[idx] = val
		}(i)
	}

	<-started
	time.Sleep(15 * time.Millisecond)
	close(release)
	wg.Wait()

	if got := calls.Load(); got != 1 {
		t.Fatalf("expected fn to run once, ran %d times", got)
	}
	for i, v := range results {
		if v != "computed-once" {
			t.Fatalf("worker %d got %q", i, v)
		}
	}
}
