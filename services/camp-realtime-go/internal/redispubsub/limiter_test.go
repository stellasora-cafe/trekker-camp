// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package redispubsub

import (
	"bufio"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"
)

func TestRedisLimiterSharesLegacyWindow(t *testing.T) {
	addr := os.Getenv("CAMP_TEST_REDIS_ADDR")
	if addr == "" {
		t.Skip("set CAMP_TEST_REDIS_ADDR to exercise a real Redis limiter")
	}
	const db = "9"
	limiter := NewRedisLimiter(addr, "", 9)
	defer limiter.Close()
	redis, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer redis.Close()
	redis.SetDeadline(time.Now().Add(3 * time.Second))
	reader := bufio.NewReader(redis)
	send := func(expected string, args ...string) {
		t.Helper()
		if err := command(redis, args...); err != nil {
			t.Fatal(err)
		}
		if got, err := line(reader); err != nil || got != expected {
			t.Fatalf("%s: got %s (%v), want %s", args[0], got, err, expected)
		}
	}
	key := "camp-realtime-test:limit:" + strconv.FormatInt(time.Now().UnixNano(), 10)
	send("+OK", "SELECT", db)
	stamp := strconv.FormatInt(time.Now().UnixMicro(), 10)
	send(":1", "ZADD", key, stamp, stamp)
	defer send(":1", "DEL", key)
	for i, expected := range []int{200, 429} {
		q := url.Values{"key": {key}, "durationMs": {"5000"}, "limit": {"2"}, "db": {db}}
		w := httptest.NewRecorder()
		limiter.ServeHTTP(w, httptest.NewRequest("GET", "/ratelimit/check?"+q.Encode(), nil))
		if w.Code != expected || w.Header().Get("X-RateLimit-Remaining") != strconv.Itoa(1-i) ||
			w.Header().Get("X-RateLimit-Reset-Ms") == "" {
			t.Fatalf("unexpected limiter response: %d %v", w.Code, w.Header())
		}
		send(":2", "ZCARD", key)
	}
}
