// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/server"
)

func main() {
	cfg := server.DefaultConfig()
	if v := os.Getenv("CAMP_MEDIA_LISTEN"); v != "" {
		cfg.ListenAddr = v
	}
	if v := parseInt64Env("CAMP_MEDIA_CACHE_MB"); v > 0 {
		cfg.CacheMaxBytes = v << 20
	}
	if v := parseInt64Env("CAMP_MEDIA_ENTRY_MAX_MB"); v > 0 {
		cfg.CacheEntryMaxBytes = v << 20
	}
	if v := parseInt64Env("CAMP_MEDIA_MAX_BODY_MB"); v > 0 {
		cfg.MaxBodyBytes = v << 20
	}
	if v := parseInt64Env("CAMP_MEDIA_UPSTREAM_TIMEOUT_SEC"); v > 0 {
		cfg.UpstreamTimeout = time.Duration(v) * time.Second
	}
	if v := os.Getenv("CAMP_FILES_DIR"); v != "" {
		cfg.FilesDir = v
	}

	if v := parseInt64Env("CAMP_VIDEO_CONCURRENCY"); v > 0 {
		cfg.VideoConcurrency = int(v)
	}
	if v := parseInt64Env("CAMP_VIDEO_TIMEOUT_SEC"); v > 0 {
		cfg.VideoTimeout = time.Duration(v) * time.Second
	}
	if v := os.Getenv("CAMP_FFMPEG_BIN"); v != "" {
		cfg.FFmpegBin = v
	}
	handler, err := server.New(cfg)
	if err != nil {
		log.Fatalf("camp-media-go init failed: %v", err)
	}
	defer func() {
		_ = handler.Close()
	}()

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       65 * time.Second,
		MaxHeaderBytes:    1 << 16,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("camp-media-go listening on %s (cache=%dMiB, maxBody=%dMiB, filesDir=%q)",
			cfg.ListenAddr, cfg.CacheMaxBytes>>20, cfg.MaxBodyBytes>>20, cfg.FilesDir)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errCh <- err
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		log.Printf("camp-media-go received %s, shutting down gracefully", sig)
	case err := <-errCh:
		log.Fatalf("camp-media-go server error: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(ctx); err != nil {
		log.Printf("camp-media-go shutdown error: %v", err)
	}
}

func parseInt64Env(key string) int64 {
	raw := os.Getenv(key)
	if raw == "" {
		return 0
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return 0
	}
	return n
}
