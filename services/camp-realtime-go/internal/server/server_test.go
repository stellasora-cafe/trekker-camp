// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestConfigAndRoutes(t *testing.T) {
	env := map[string]string{}
	read := func(k string) string {
		return env[k]
	}
	for _, tc := range []struct {
		k, v string
	}{{"CAMP_REDIS_ADDR", "redis:6379"}, {"CAMP_UPSTREAM_ORIGIN", "file:///tmp"}, {"CAMP_WEBHOOK_WORKERS", "0"}, {"CAMP_WEBHOOK_QUEUE", "-1"}} {
		env[tc.k] = tc.v
		if _, err := ConfigFrom(read); err == nil {
			t.Fatal(tc)
		}
		delete(env, tc.k)
	}
	env["CAMP_STREAM_SHARED_SECRET"] = "token"
	cfg, err := ConfigFrom(read)
	if err != nil || cfg.Workers != 8 || cfg.Queue != 1024 {
		t.Fatal(cfg, err)
	}
	s := New(cfg)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	}()
	for _, tc := range []struct {
		method, path string
		status       int
	}{{"GET", "/streaming", 401}, {"GET", "/ratelimit/check?key=ip&limit=1&window=60", 200}, {"POST", "/dispatch/webhook", 400}, {"POST", "/dispatch/push", 400}, {"GET", "/dispatch/webhook", 405}, {"GET", "/feed/a", 404}} {
		w := httptest.NewRecorder()
		s.HTTP.Handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, strings.NewReader("{}")))
		if w.Code != tc.status {
			t.Fatal(tc, w.Code)
		}
	}
	w := httptest.NewRecorder()
	s.HTTP.Handler.ServeHTTP(w, httptest.NewRequest("GET", "/healthz", nil))
	var metrics map[string]any
	if json.Unmarshal(w.Body.Bytes(), &metrics) != nil || metrics["rateLimitEntries"] != float64(1) || metrics["redisConnected"] != false || metrics["wsClients"] != float64(0) {
		t.Fatal(metrics)
	}
}
