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
	"crypto/subtle"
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
	AuthURL, InternalSecret                                string
	AllowGuest                                             bool
	RedisDB                                                int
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
	if raw := get("CAMP_REDIS_DB"); raw != "" {
		db, err := strconv.Atoi(raw)
		if err != nil || db < 0 || db > 65535 {
			return cfg, errors.New("invalid CAMP_REDIS_DB")
		}
		cfg.RedisDB = db
	}
	cfg.InternalSecret = get("CAMP_INTERNAL_AUTH_SECRET")
	cfg.AllowGuest = get("CAMP_ALLOW_GUEST_STREAM") == "1"
	if raw := get("CAMP_UPSTREAM_ORIGIN"); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "http" && u.Scheme != "https") {
			return cfg, errors.New("invalid CAMP_UPSTREAM_ORIGIN")
		}
		cfg.Origin = u
	}
	if raw := get("CAMP_AUTH_URL"); raw != "" {
		u, err := url.Parse(raw)
		if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" || (u.Scheme != "http" && u.Scheme != "https") || cfg.InternalSecret == "" {
			return cfg, errors.New("CAMP_AUTH_URL requires a valid HTTP(S) URL and CAMP_INTERNAL_AUTH_SECRET")
		}
		cfg.AuthURL = u.String()
	} else if cfg.InternalSecret != "" && cfg.Origin != nil {
		cfg.AuthURL = cfg.Origin.ResolveReference(&url.URL{Path: "/_internal/realtime-auth"}).String()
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
	redisLimit *redispubsub.RedisLimiter
	pool       *dispatcher.Pool
	feed       *feedcache.Cache
	cancel     context.CancelFunc
	bridgeDone chan struct{}
}

func New(cfg Config) *Server {
	ctx, cancel := context.WithCancel(context.Background())
	trusted := hub.SharedSecret(cfg.Secret)
	h := hub.New(trusted)
	clientMode := cfg.AuthURL != "" || cfg.AllowGuest
	if clientMode {
		h.EnableClients(cfg.AuthURL, cfg.InternalSecret, cfg.AllowGuest)
	}
	s := &Server{hub: h, limiter: ratelimit.New(65536), pool: dispatcher.New(cfg.Workers, cfg.Queue, ssrf.Policy{}), cancel: cancel, bridgeDone: make(chan struct{})}
	if cfg.RedisAddr != "" {
		s.redisLimit = redispubsub.NewRedisLimiter(cfg.RedisAddr, cfg.RedisPassword, cfg.RedisDB)
	}
	s.bridge = &redispubsub.Bridge{Addr: cfg.RedisAddr, Password: cfg.RedisPassword, Channel: cfg.RedisChannel, Broadcast: h.Broadcast, State: h.RedisState}
	go func() {
		defer close(s.bridgeDone)
		if cfg.RedisAddr != "" {
			s.bridge.Run(ctx)
		}
	}()
	m := http.NewServeMux()
	m.HandleFunc("GET /streaming", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Secret != "" && trusted(r) {
			h.ServeHTTP(w, r)
		} else if clientMode {
			h.ServeClientHTTP(w, r)
		} else {
			http.Error(w, "unauthorized", 401)
		}
	})
	if clientMode {
		m.HandleFunc("GET /client-ws", h.ServeClientHTTP)
		m.HandleFunc("GET /client-streaming", h.ServeClientHTTP)
	}
	m.HandleFunc("GET /ratelimit/check", protectInternal(cfg, func(w http.ResponseWriter, r *http.Request) {
		if !r.URL.Query().Has("durationMs") {
			s.limiter.ServeHTTP(w, r)
		} else if s.redisLimit != nil {
			s.redisLimit.ServeHTTP(w, r)
		} else {
			http.Error(w, "Redis rate limiter unavailable", 503)
		}
	}))
	m.HandleFunc("POST /dispatch/webhook", protectInternal(cfg, s.pool.Webhook))
	m.HandleFunc("POST /dispatch/push", protectInternal(cfg, s.pool.Push))
	m.HandleFunc("GET /healthz", s.health)
	if cfg.Origin != nil {
		s.feed = feedcache.New(*cfg.Origin, 5*time.Minute, 8<<20)
		m.Handle("GET /feed/{path...}", s.feed)
	}
	s.HTTP = &http.Server{Addr: cfg.Listen, Handler: m, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}
	return s
}

func protectInternal(cfg Config, handle http.HandlerFunc) http.HandlerFunc {
	if cfg.InternalSecret == "" && cfg.AuthURL == "" && !cfg.AllowGuest {
		return handle
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if cfg.InternalSecret == "" {
			http.NotFound(w, r)
		} else if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Camp-Internal-Secret")), []byte(cfg.InternalSecret)) != 1 {
			http.Error(w, "unauthorized", 401)
		} else {
			handle(w, r)
		}
	}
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
	if s.redisLimit != nil {
		s.redisLimit.Close()
	}
	<-s.bridgeDone
	return err
}
