// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package redispubsub

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Use the same sorted set, request-counting behavior, and reset time as the
// backend's ratelimiter package, including when some requests use fallback.
const limitScript = `
local key, now, window, max = KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', key, 0, now - window * 1000)
local count = redis.call('ZCARD', key)
redis.call('ZADD', key, ARGV[1], ARGV[1])
local oldest = redis.call('ZRANGE', key, -max, -max)
if #oldest == 0 then oldest = redis.call('ZRANGE', key, 0, 0) end
redis.call('ZREMRANGEBYRANK', key, 0, -(max + 1))
redis.call('PEXPIRE', key, window)
return { math.max(0, max - count), math.floor(tonumber(oldest[1]) / 1000) + window, max }
`

var limitScriptDigest = func() string {
	sum := sha1.Sum([]byte(limitScript))
	return hex.EncodeToString(sum[:])
}()

type redisConn struct {
	net.Conn
	reader *bufio.Reader
}

type RedisLimiter struct {
	addr, password string
	db             int
	mu             sync.Mutex
	idle           []*redisConn
	closed         bool
	slots          chan struct{}
}

func NewRedisLimiter(addr, password string, db int) *RedisLimiter {
	return &RedisLimiter{addr: addr, password: password, db: db, slots: make(chan struct{}, 32)}
}

func (l *RedisLimiter) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
	for _, conn := range l.idle {
		conn.Close()
	}
	l.idle = nil
}

func (l *RedisLimiter) connect(ctx context.Context) (*redisConn, error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, net.ErrClosed
	}
	if n := len(l.idle); n != 0 {
		conn := l.idle[n-1]
		l.idle[n-1] = nil
		l.idle = l.idle[:n-1]
		l.mu.Unlock()
		return conn, nil
	}
	l.mu.Unlock()

	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", l.addr)
	if err != nil {
		return nil, err
	}
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	client := &redisConn{Conn: conn, reader: bufio.NewReader(conn)}
	status := func(args ...string) error {
		if err := command(client, args...); err != nil {
			return err
		}
		if s, err := line(client.reader); err != nil || s != "+OK" {
			return errors.New("Redis rejected limiter connection")
		}
		return nil
	}
	if l.password != "" {
		if err := status("AUTH", l.password); err != nil {
			conn.Close()
			return nil, err
		}
	}
	if l.db != 0 {
		if err := status("SELECT", strconv.Itoa(l.db)); err != nil {
			conn.Close()
			return nil, err
		}
	}
	return client, nil
}

func (l *RedisLimiter) check(ctx context.Context, key, duration, limit string) ([]string, error) {
	select {
	case l.slots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	defer func() { <-l.slots }()
	conn, err := l.connect(ctx)
	if err != nil {
		return nil, err
	}
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	good := false
	defer func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if good && !l.closed {
			l.idle = append(l.idle, conn)
		} else {
			conn.Close()
		}
	}()
	now := strconv.FormatInt(time.Now().UnixMicro(), 10)
	args := []string{"EVALSHA", limitScriptDigest, "1", key, now, duration, limit}
	if err := command(conn, args...); err != nil {
		return nil, err
	}
	if peek, err := conn.reader.Peek(1); err == nil && peek[0] == '-' {
		msg, err := line(conn.reader)
		if err != nil || !strings.HasPrefix(msg, "-NOSCRIPT ") {
			return nil, errors.New("Redis rejected limiter script")
		}
		args[0], args[1] = "EVAL", limitScript
		if err := command(conn, args...); err != nil {
			return nil, err
		}
	}
	fields, err := readArray(conn.reader)
	good = err == nil && len(fields) == 3
	if !good {
		return nil, errors.New("invalid Redis limiter response")
	}
	return fields, nil
}

func (l *RedisLimiter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	q := r.URL.Query()
	key, duration, limit := q.Get("key"), q.Get("durationMs"), q.Get("limit")
	window, errWindow := strconv.Atoi(duration)
	maxRequests, errLimit := strconv.Atoi(limit)
	if len(key) == 0 || len(key) > 1024 || (!strings.HasPrefix(key, "limit:") && !strings.Contains(key, ":limit:")) ||
		errWindow != nil || window < 1 || window > 7*24*60*60*1000 ||
		errLimit != nil || maxRequests < 1 || maxRequests > 1_000_000 || q.Get("db") != strconv.Itoa(l.db) {
		http.Error(w, "invalid Redis rate-limit parameters", 400)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 40*time.Millisecond)
	defer cancel()
	fields, err := l.check(ctx, key, duration, limit)
	if err != nil {
		http.Error(w, "rate limiter unavailable", 503)
		return
	}
	w.Header().Set("X-RateLimit-Remaining", fields[0])
	w.Header().Set("X-RateLimit-Reset-Ms", fields[1])
	w.Header().Set("X-RateLimit-Limit", fields[2])
	if fields[0] == "0" {
		reset, _ := strconv.ParseInt(fields[1], 10, 64)
		seconds := (reset - time.Now().UnixMilli() + 999) / 1000
		w.Header().Set("Retry-After", strconv.FormatInt(max(seconds, 1), 10))
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	w.WriteHeader(http.StatusOK)
}
