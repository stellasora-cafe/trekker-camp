// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"camp/realtime/internal/dispatcher"
	"camp/realtime/internal/feedcache"
	"camp/realtime/internal/hub"
	"camp/realtime/internal/ratelimit"
	"camp/realtime/internal/redispubsub"
	"camp/realtime/internal/ssrf"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"strconv"
	"time"
)

type Config struct {
	Listen, Secret, RedisAddr, RedisPassword, RedisChannel string
	Origin                                                 *url.URL
	Workers, Queue                                         int
}

func ConfigFrom(get func(string) string) (Config, error) {
	cfg := Config{Listen: get("CAMP_LISTEN_ADDR"), Secret: get("CAMP_STREAM_SHARED_SECRET"), RedisAddr: get("CAMP_REDIS_ADDR"), RedisPassword: get("CAMP_REDIS_PASSWORD"), RedisChannel: get("CAMP_REDIS_CHANNEL"), Workers: 8, Queue: 1024}
	if cfg.Listen == "" {
		cfg.Listen = "127.0.0.1:8080"
	}
	if cfg.RedisAddr != "" {
		if _, _, err := net.SplitHostPort(cfg.RedisAddr); err != nil || cfg.RedisChannel == "" {
			return cfg, errors.New("Redis requires host:port and CAMP_REDIS_CHANNEL")
		}
	}
	if raw := get("CAMP_UPSTREAM_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "http" && u.Scheme != "https") {
			return cfg, errors.New("invalid CAMP_UPSTREAM_ORIGIN")
		}
		cfg.Origin = u
	}
	for _, setting := range []struct {
		name   string
		target *int
		max    int
	}{{"CAMP_WEBHOOK_WORKERS", &cfg.Workers, 256}, {"CAMP_WEBHOOK_QUEUE", &cfg.Queue, 65536}} {
		if raw := get(setting.name); raw != "" {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > setting.max {
				return cfg, errors.New("invalid " + setting.name)
			}
			*setting.target = n
		}
	}
	return cfg, nil
}

type Server struct {
	HTTP       *http.Server
	hub        *hub.Hub
	bridge     *redispubsub.Bridge
	limiter    *ratelimit.Limiter
	pool       *dispatcher.Pool
	feed       *feedcache.Cache
	cancel     context.CancelFunc
	bridgeDone chan struct{}
}

func New(cfg Config) *Server {
	ctx, cancel := context.WithCancel(context.Background())
	h := hub.New(hub.SharedSecret(cfg.Secret))
	s := &Server{hub: h, limiter: ratelimit.New(65536), pool: dispatcher.New(cfg.Workers, cfg.Queue, ssrf.Policy{}), cancel: cancel, bridgeDone: make(chan struct{})}
	s.bridge = &redispubsub.Bridge{Addr: cfg.RedisAddr, Password: cfg.RedisPassword, Channel: cfg.RedisChannel, Broadcast: h.Broadcast}
	go func() {
		defer close(s.bridgeDone)
		if cfg.RedisAddr != "" {
			s.bridge.Run(ctx)
		}
	}()
	m := http.NewServeMux()
	m.Handle("GET /streaming", h)
	m.Handle("GET /ratelimit/check", s.limiter)
	m.HandleFunc("POST /dispatch/webhook", s.pool.Webhook)
	m.HandleFunc("POST /dispatch/push", s.pool.Push)
	m.HandleFunc("GET /healthz", s.health)
	if cfg.Origin != nil {
		s.feed = feedcache.New(*cfg.Origin, 5*time.Minute, 8<<20)
		m.Handle("GET /feed/{path...}", s.feed)
	}
	s.HTTP = &http.Server{Addr: cfg.Listen, Handler: m, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}
	return s
}

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	clients, subs := s.hub.Counts()
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	var feeds map[string]any
	if s.feed != nil {
		feeds = s.feed.Stats()
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]any{"wsClients": clients, "subscriptions": subs, "redisConnected": s.bridge.Connected.Load(), "rateLimitEntries": s.limiter.Count(), "webhook": s.pool.Stats(), "feed": feeds, "goroutines": runtime.NumGoroutine(), "memoryMB": float64(mem.Alloc) / (1 << 20)})
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.cancel()
	s.hub.Close()
	err := s.HTTP.Shutdown(ctx)
	if err != nil {
		s.HTTP.Close()
	}
	s.pool.Close(ctx)
	s.limiter.Close()
	<-s.bridgeDone
	return err
}
