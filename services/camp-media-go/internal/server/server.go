// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package server

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"runtime"
	"strings"
	"time"

	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/cache"
	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/identicon"
	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/imgproc"
	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/ssrf"
	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/urlpreview"
	"github.com/stellasora-cafe/trekker-camp/services/camp-media-go/internal/videothumb"
)

var (
	errTooLargeToCache = errors.New("payload exceeds cache entry limit")
	errPayloadTooLarge = errors.New("payload exceeds maximum allowed size")
	errUnsupportedType = errors.New("unsupported upstream media content type")
)

type upstreamStatusError struct {
	code int
}

func (e upstreamStatusError) Error() string {
	return fmt.Sprintf("upstream returned status %d", e.code)
}

// Config controls runtime limits and optional routes for camp-media-go.
type Config struct {
	VideoConcurrency     int
	VideoTimeout         time.Duration
	FFmpegBin            string
	ListenAddr           string
	CacheMaxBytes        int64
	CacheEntryMaxBytes   int64
	CacheTTL             time.Duration
	MaxBodyBytes         int64
	UpstreamTimeout      time.Duration
	FilesDir             string
	AllowPrivateUpstream bool
	UserAgent            string
}

func DefaultConfig() Config {
	return Config{
		ListenAddr:       ":3090",
		VideoConcurrency: 2, VideoTimeout: 15 * time.Second, FFmpegBin: "ffmpeg",
		CacheMaxBytes:      64 << 20, // 64 MiB
		CacheEntryMaxBytes: 2 << 20,  // 2 MiB
		CacheTTL:           24 * time.Hour,
		MaxBodyBytes:       32 << 20, // 32 MiB
		UpstreamTimeout:    15 * time.Second,
		UserAgent:          "camp-media-go/1.0",
	}
}

type Server struct {
	imageJobs chan struct{}
	previews  *cache.ByteLRU
	videos    *videothumb.Generator
	cfg       Config
	mux       *http.ServeMux
	cache     *cache.ByteLRU
	flights   cache.FlightGroup[cache.Entry]
	client    *http.Client
	filesRoot *os.Root
}

func New(cfg Config) (*Server, error) {
	def := DefaultConfig()
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = def.ListenAddr
	}
	if cfg.CacheMaxBytes <= 0 {
		cfg.CacheMaxBytes = def.CacheMaxBytes
	}
	if cfg.CacheEntryMaxBytes <= 0 {
		cfg.CacheEntryMaxBytes = def.CacheEntryMaxBytes
	}
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = def.CacheTTL
	}
	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = def.MaxBodyBytes
	}
	if cfg.UpstreamTimeout <= 0 {
		cfg.UpstreamTimeout = def.UpstreamTimeout
	}
	if cfg.UserAgent == "" {
		cfg.UserAgent = def.UserAgent
	}

	if cfg.VideoConcurrency <= 0 {
		cfg.VideoConcurrency = def.VideoConcurrency
	}
	if cfg.VideoTimeout <= 0 {
		cfg.VideoTimeout = def.VideoTimeout
	}
	if cfg.FFmpegBin == "" {
		cfg.FFmpegBin = def.FFmpegBin
	}
	var filesRoot *os.Root
	if strings.TrimSpace(cfg.FilesDir) != "" {
		root, err := os.OpenRoot(cfg.FilesDir)
		if err != nil {
			return nil, fmt.Errorf("open files dir %q: %w", cfg.FilesDir, err)
		}
		filesRoot = root
	}

	dialer := ssrf.NewSafeDialer(5*time.Second, cfg.AllowPrivateUpstream)
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: cfg.UpstreamTimeout,
		ExpectContinueTimeout: 1 * time.Second,
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   cfg.UpstreamTimeout * 2,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 {
				return errors.New("too many redirects")
			}
			if _, err := ssrf.ValidateURL(req.URL.String(), cfg.AllowPrivateUpstream); err != nil {
				return err
			}
			req.Header.Set("User-Agent", cfg.UserAgent)
			return nil
		},
	}

	s := &Server{
		cfg:       cfg,
		imageJobs: make(chan struct{}, 2),
		previews:  cache.NewByteLRU(16<<20, 15*time.Minute),
		videos:    videothumb.New(videothumb.FFmpeg(cfg.FFmpegBin), cfg.VideoConcurrency, cfg.VideoTimeout, cfg.MaxBodyBytes),
		mux:       http.NewServeMux(),
		cache:     cache.NewByteLRU(cfg.CacheMaxBytes, cfg.CacheTTL),
		client:    client,
		filesRoot: filesRoot,
	}

	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("HEAD /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /identicon/{seed}", s.handleIdenticon)
	s.mux.HandleFunc("HEAD /identicon/{seed}", s.handleIdenticon)
	s.mux.HandleFunc("GET /proxy/{rest...}", s.remoteHandler(s.handleProxy))
	s.mux.HandleFunc("HEAD /proxy/{rest...}", s.remoteHandler(s.handleProxy))
	s.mux.HandleFunc("GET /files/{key...}", s.handleFiles)
	s.mux.HandleFunc("HEAD /files/{key...}", s.handleFiles)

	s.mux.HandleFunc("GET /url", s.remoteHandler(s.handlePreview))
	s.mux.HandleFunc("GET /video-thumbnail", s.remoteHandler(s.handleVideo))
	s.mux.HandleFunc("GET /video-thumbnail/thumbnail.webp", s.remoteHandler(s.handleVideo))
	return s, nil
}

func (s *Server) remoteHandler(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.UserAgent(), "camp-media-go") {
			http.Error(w, "recursive edge request rejected", http.StatusLoopDetected)
			return
		}

		next(w, r)
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) Close() error {
	s.client.CloseIdleConnections()
	if s.filesRoot != nil {
		return s.filesRoot.Close()
	}
	return nil
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	payload := map[string]any{
		"status": "ok",
		"cache":  s.cache.Stats(),
		"runtime": map[string]any{
			"goroutines": runtime.NumGoroutine(),
			"allocMB":    float64(mem.Alloc) / (1024 * 1024),
			"sysMB":      float64(mem.Sys) / (1024 * 1024),
		},
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) handleIdenticon(w http.ResponseWriter, r *http.Request) {
	seed := r.PathValue("seed")
	if seed == "" || len(seed) > 256 {
		http.Error(w, "invalid identicon seed", http.StatusBadRequest)
		return
	}

	cacheKey := "identicon:" + seed
	if entry, ok := s.cache.Get(cacheKey); ok {
		s.writeCachedEntry(w, r, entry, "HIT")
		return
	}

	entry, err, _ := s.flights.Do(cacheKey, func() (cache.Entry, error) {
		if existing, ok := s.cache.Get(cacheKey); ok {
			return existing, nil
		}
		pngBytes, err := identicon.GeneratePNG(seed, 128)
		if err != nil {
			return cache.Entry{}, err
		}
		e := cache.Entry{
			Body:        pngBytes,
			ContentType: "image/png",
			ETag:        computeETag(pngBytes),
		}
		s.cache.Set(cacheKey, e)
		return e, nil
	})
	if err != nil {
		http.Error(w, "failed to render identicon", http.StatusInternalServerError)
		return
	}
	s.writeCachedEntry(w, r, entry, "MISS")
}

func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request) {
	rawURL := r.URL.Query().Get("url")
	targetURL, err := ssrf.ValidateURL(rawURL, s.cfg.AllowPrivateUpstream)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ssrf.ErrBlockedAddress) {
			status = http.StatusForbidden
		}
		http.Error(w, err.Error(), status)
		return
	}

	options := imgproc.FromQuery(r.URL.Query())
	cacheKey := fmt.Sprintf("proxy:%d:%t:%s", options.Limit, options.Static, targetURL)
	if entry, ok := s.cache.Get(cacheKey); ok {
		s.writeCachedEntry(w, r, entry, "HIT")
		return
	}

	entry, err, _ := s.flights.Do(cacheKey, func() (cache.Entry, error) {
		if existing, ok := s.cache.Get(cacheKey); ok {
			return existing, nil
		}
		e, err := s.fetchCacheableUpstream(targetURL, options)
		if err == nil && int64(len(e.Body)) <= s.cfg.CacheEntryMaxBytes {
			s.cache.Set(cacheKey, e)
		}
		return e, err
	})
	if err != nil {
		if errors.Is(err, errTooLargeToCache) {
			s.streamProxyDirect(w, r, targetURL)
			return
		}
		s.writeProxyError(w, err)
		return
	}

	s.writeCachedEntry(w, r, entry, "MISS")
}

func (s *Server) fetchCacheableUpstream(targetURL *url.URL, options imgproc.Options) (cache.Entry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), s.cfg.UpstreamTimeout)
	defer cancel()

	resp, err := s.get(ctx, targetURL, "image/*, video/*, audio/*;q=0.9, */*;q=0.1", "")
	if err != nil {
		return cache.Entry{}, err
	}
	defer resp.Body.Close()
	if resp.ContentLength > s.cfg.MaxBodyBytes {
		return cache.Entry{}, errPayloadTooLarge
	}
	reader := bufio.NewReader(resp.Body)
	sample, peekErr := reader.Peek(512)
	if peekErr != nil && !errors.Is(peekErr, io.EOF) {
		return cache.Entry{}, peekErr
	}
	contentType, ok := validateContentType(resp.Header.Get("Content-Type"), sample)
	if !ok {
		return cache.Entry{}, errUnsupportedType
	}
	transform := options != (imgproc.Options{}) && (strings.HasPrefix(contentType, "image/") || contentType == "application/octet-stream")
	limit := min(s.cfg.MaxBodyBytes, s.cfg.CacheEntryMaxBytes)
	if transform {
		select {
		case s.imageJobs <- struct{}{}:
			defer func() { <-s.imageJobs }()
		case <-ctx.Done():
			return cache.Entry{}, ctx.Err()
		}
		limit = s.cfg.MaxBodyBytes
	}
	if resp.ContentLength > limit {
		return cache.Entry{}, errTooLargeToCache
	}
	body, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return cache.Entry{}, err
	}
	if int64(len(body)) > limit {
		if limit == s.cfg.MaxBodyBytes {
			return cache.Entry{}, errPayloadTooLarge
		}
		return cache.Entry{}, errTooLargeToCache
	}
	if transform {
		body, contentType, err = options.Apply(body, contentType)
		if err != nil {
			return cache.Entry{}, err
		}
		if int64(len(body)) > s.cfg.MaxBodyBytes {
			return cache.Entry{}, errPayloadTooLarge
		}
	}
	return cache.Entry{
		Body:        body,
		ContentType: contentType,
		ETag:        computeETag(body),
	}, nil
}

func (s *Server) streamProxyDirect(w http.ResponseWriter, r *http.Request, targetURL *url.URL) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, targetURL.String(), nil)
	if err != nil {
		http.Error(w, "invalid upstream request", http.StatusBadRequest)
		return
	}
	req.Header.Set("User-Agent", s.cfg.UserAgent)
	req.Header.Set("Accept", "image/*, video/*, audio/*;q=0.9, */*;q=0.1")

	resp, err := s.client.Do(req)
	if err != nil {
		s.writeProxyError(w, err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		s.writeProxyError(w, upstreamStatusError{code: resp.StatusCode})
		return
	}
	if resp.ContentLength > s.cfg.MaxBodyBytes {
		http.Error(w, errPayloadTooLarge.Error(), http.StatusRequestEntityTooLarge)
		return
	}

	var sniff [512]byte
	n, readErr := io.ReadFull(resp.Body, sniff[:])
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		http.Error(w, "failed to read upstream media", http.StatusBadGateway)
		return
	}

	contentType, ok := validateContentType(resp.Header.Get("Content-Type"), sniff[:n])
	if !ok {
		http.Error(w, errUnsupportedType.Error(), http.StatusUnsupportedMediaType)
		return
	}

	setMediaSecurityHeaders(w, contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Cache", "BYPASS")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}

	if n > 0 {
		if _, err := w.Write(sniff[:n]); err != nil {
			return
		}
	}
	remaining := s.cfg.MaxBodyBytes - int64(n)
	if remaining > 0 {
		_, _ = io.Copy(w, io.LimitReader(resp.Body, remaining))
	}
}

func (s *Server) handleFiles(w http.ResponseWriter, r *http.Request) {
	if s.filesRoot == nil {
		http.NotFound(w, r)
		return
	}
	rawKey := r.PathValue("key")
	if rawKey == "" || strings.ContainsRune(rawKey, '\x00') || strings.ContainsRune(rawKey, '\\') {
		http.NotFound(w, r)
		return
	}
	clean := strings.TrimPrefix(path.Clean("/"+rawKey), "/")
	if clean == "" || clean == "." || strings.HasPrefix(clean, "..") {
		http.NotFound(w, r)
		return
	}

	f, err := s.filesRoot.Open(clean)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	stat, err := f.Stat()
	if err != nil || stat.IsDir() {
		http.NotFound(w, r)
		return
	}

	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	http.ServeContent(w, r, stat.Name(), stat.ModTime(), f)
}

func (s *Server) writeCachedEntry(w http.ResponseWriter, r *http.Request, entry cache.Entry, cacheState string) {
	setMediaSecurityHeaders(w, entry.ContentType)
	if entry.ContentType == "application/json" {
		w.Header().Set("Cache-Control", "public, max-age=900")
	} else {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	w.Header().Set("ETag", entry.ETag)
	w.Header().Set("X-Cache", cacheState)

	if match := r.Header.Get("If-None-Match"); match != "" && match == entry.ETag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(entry.Body)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(entry.Body)
}

func (s *Server) writeProxyError(w http.ResponseWriter, err error) {
	var statusErr upstreamStatusError
	switch {
	case errors.Is(err, ssrf.ErrBlockedAddress):
		http.Error(w, err.Error(), http.StatusForbidden)
	case errors.Is(err, ssrf.ErrInvalidURL):
		http.Error(w, err.Error(), http.StatusBadRequest)
	case errors.Is(err, videothumb.ErrUnavailable):
		http.Error(w, "ffmpeg unavailable", http.StatusServiceUnavailable)
	case errors.Is(err, context.DeadlineExceeded):
		http.Error(w, "upstream timeout", http.StatusGatewayTimeout)
	case errors.Is(err, errPayloadTooLarge), errors.Is(err, imgproc.ErrPixels), errors.Is(err, videothumb.ErrTooLarge):
		http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
	case errors.Is(err, errUnsupportedType):
		http.Error(w, err.Error(), http.StatusUnsupportedMediaType)
	case errors.As(err, &statusErr):
		if statusErr.code == http.StatusNotFound || statusErr.code == http.StatusGone {
			http.Error(w, statusErr.Error(), http.StatusNotFound)
			return
		}
		http.Error(w, statusErr.Error(), http.StatusBadGateway)
	default:
		http.Error(w, "upstream media fetch failed", http.StatusBadGateway)
	}
}

func setMediaSecurityHeaders(w http.ResponseWriter, contentType string) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; sandbox")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Disposition", "inline")
}

func validateContentType(rawHeader string, sample []byte) (string, bool) {
	mediaType := ""
	if rawHeader != "" {
		if parsed, _, err := mime.ParseMediaType(rawHeader); err == nil {
			mediaType = strings.ToLower(parsed)
		}
	}
	if mediaType == "" && len(sample) > 0 {
		if parsed, _, err := mime.ParseMediaType(http.DetectContentType(sample)); err == nil {
			mediaType = strings.ToLower(parsed)
		}
	}
	if mediaType == "image/svg+xml" {
		return "", false
	}
	if strings.HasPrefix(mediaType, "image/") ||
		strings.HasPrefix(mediaType, "video/") ||
		strings.HasPrefix(mediaType, "audio/") ||
		mediaType == "application/octet-stream" {
		return mediaType, true
	}
	return "", false
}

func computeETag(data []byte) string {
	sum := sha256.Sum256(data)
	return `"` + hex.EncodeToString(sum[:12]) + `"`
}

// get opens an already validated URL with the same redirect and dial policy as the proxy.
func (s *Server) get(ctx context.Context, target *url.URL, accept, lang string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", accept)
	req.Header.Set("User-Agent", s.cfg.UserAgent)
	if lang != "" {
		req.Header.Set("Accept-Language", lang)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, upstreamStatusError{resp.StatusCode}
	}
	return resp, nil
}

func (s *Server) serveVariant(w http.ResponseWriter, r *http.Request, c *cache.ByteLRU, key string, fetch func() (cache.Entry, error)) {
	if e, ok := c.Get(key); ok {
		s.writeCachedEntry(w, r, e, "HIT")
		return
	}
	e, err, _ := s.flights.Do(key, func() (cache.Entry, error) {
		if e, ok := c.Get(key); ok {
			return e, nil
		}
		e, err := fetch()
		if err == nil {
			e.ETag = computeETag(e.Body)
			c.Set(key, e)
		}
		return e, err
	})
	if err != nil {
		s.writeProxyError(w, err)
		return
	}
	s.writeCachedEntry(w, r, e, "MISS")
}

func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	target, err := ssrf.ValidateURL(q.Get("url"), s.cfg.AllowPrivateUpstream)
	if err != nil {
		s.writeProxyError(w, err)
		return
	}
	lang := strings.TrimSpace(q.Get("lang"))
	if len(lang) > 128 || strings.ContainsAny(lang, "\r\n\x00") {
		http.Error(w, "invalid language", 400)
		return
	}
	key := "preview:" + lang + "\x00" + target.String()
	s.serveVariant(w, r, s.previews, key, func() (cache.Entry, error) {
		ctx, cancel := context.WithTimeout(context.Background(), s.cfg.UpstreamTimeout)
		defer cancel()
		resp, err := s.get(ctx, target, "text/html, application/xhtml+xml", lang)
		if err != nil {
			return cache.Entry{}, err
		}
		defer resp.Body.Close()
		typ, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		if typ != "text/html" && typ != "application/xhtml+xml" {
			return cache.Entry{}, errUnsupportedType
		}
		const limit = 2 << 20
		if resp.ContentLength > limit {
			return cache.Entry{}, errPayloadTooLarge
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
		if err != nil {
			return cache.Entry{}, err
		}
		if len(body) > limit {
			return cache.Entry{}, errPayloadTooLarge
		}
		data, err := json.Marshal(urlpreview.Parse(string(body), resp.Request.URL))
		return cache.Entry{Body: data, ContentType: "application/json"}, err
	})
}

func (s *Server) handleVideo(w http.ResponseWriter, r *http.Request) {
	target, err := ssrf.ValidateURL(r.URL.Query().Get("url"), s.cfg.AllowPrivateUpstream)
	if err != nil {
		s.writeProxyError(w, err)
		return
	}
	s.serveVariant(w, r, s.cache, "video:"+target.String(), func() (cache.Entry, error) {
		body, err := s.videos.Generate(context.Background(), func(ctx context.Context) (io.ReadCloser, error) {
			resp, err := s.get(ctx, target, "video/*, application/octet-stream", "")
			if err != nil {
				return nil, err
			}
			if resp.ContentLength > s.cfg.MaxBodyBytes {
				resp.Body.Close()
				return nil, errPayloadTooLarge
			}
			return resp.Body, nil
		})
		return cache.Entry{Body: body, ContentType: "image/jpeg"}, err
	})
}
