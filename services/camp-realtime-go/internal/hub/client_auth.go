// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

type clientCredentials struct {
	Token          *string `json:"token,omitempty"`
	Protocol       string  `json:"protocol,omitempty"`
	ClientAPI      bool    `json:"clientApi"`
	DesktopVersion string  `json:"desktopVersion,omitempty"`
	HostAPI        string  `json:"hostApi,omitempty"`
}

type identity struct {
	OK           bool     `json:"ok"`
	UserID       string   `json:"userId"`
	SessionID    string   `json:"sessionId"`
	Revoked      bool     `json:"revoked"`
	Suspended    bool     `json:"suspended"`
	CanLTL       bool     `json:"canLtl"`
	BlockedBy    []string `json:"blockedBy"`
	Muted        []string `json:"muted"`
	MutedRenotes []string `json:"mutedRenotes"`
	excluded     map[string]bool
	renoteMuted  map[string]bool
}

type authResult struct {
	identity
	status int
	body   []byte
}

type authEntry struct {
	authResult
	until time.Time
}

type authFlight struct {
	done       chan struct{}
	generation uint64
	authResult
}

type clientAuth struct {
	mu          sync.Mutex
	url, secret string
	allowGuest  bool
	http        *http.Client
	generation  uint64
	redisReady  bool
	cache       map[[sha256.Size]byte]authEntry
	inflight    map[[sha256.Size]byte]*authFlight
}

func (h *Hub) EnableClients(authURL, secret string, allowGuest bool) {
	transport := &http.Transport{MaxIdleConnsPerHost: 32, IdleConnTimeout: 30 * time.Second}
	h.auth = &clientAuth{
		url: authURL, secret: secret, allowGuest: allowGuest,
		http: &http.Client{Transport: transport, Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
		cache: make(map[[sha256.Size]byte]authEntry), inflight: make(map[[sha256.Size]byte]*authFlight),
	}
	h.browserClients = make(map[*Client]struct{})
	h.byUser = make(map[string]map[*Client]struct{})
}

func parseCredentials(r *http.Request) (clientCredentials, bool) {
	query := r.URL.Query()
	value := func(header, key string) string {
		if s := r.Header.Get(header); s != "" {
			return s
		}
		return query.Get(key)
	}
	c := clientCredentials{ClientAPI: r.URL.Path == "/client-streaming", Protocol: value("X-Camp-Client", "client")}
	if token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		c.Token = &token
	} else if query.Has("i") {
		token := query.Get("i")
		c.Token = &token
	}
	if c.Token != nil && (len(*c.Token) == 0 || len(*c.Token) > 4096) {
		return c, false
	}
	// Only the first-party client protocols are accepted at this gateway.
	if c.ClientAPI {
		c.DesktopVersion = value("X-Camp-Desktop-Version", "desktopVersion")
		c.HostAPI = value("X-Camp-Host-Api", "hostApi")
		return c, c.Protocol == "desktop-v1"
	}
	return c, c.Protocol == "web-v1" || (c.Protocol == "" && c.Token == nil)
}

func (a *clientAuth) fetch(data []byte, credentials clientCredentials) authResult {
	r, err := http.NewRequest(http.MethodPost, a.url, bytes.NewReader(data))
	if err != nil {
		return authResult{status: 503}
	}
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Camp-Internal-Secret", a.secret)
	response, err := a.http.Do(r)
	if err != nil {
		return authResult{status: 503}
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, (1<<20)+1))
	if err != nil || len(body) > 1<<20 {
		return authResult{status: 503}
	}
	if response.StatusCode == 426 {
		return authResult{status: 426, body: body}
	}
	if response.StatusCode != 200 {
		return authResult{status: 503}
	}
	var id identity
	if json.Unmarshal(body, &id) != nil {
		return authResult{status: 503}
	}
	if id.Suspended {
		return authResult{status: 403}
	}
	if id.Revoked && credentials.Token != nil && strings.HasPrefix(*credentials.Token, "cs_") {
		return authResult{identity: id}
	}
	if !id.OK || (id.UserID == "") != (credentials.Token == nil) ||
		(credentials.Token != nil && strings.HasPrefix(*credentials.Token, "cs_") && id.SessionID == "") {
		return authResult{status: 401}
	}
	id.excluded = make(map[string]bool, len(id.BlockedBy)+len(id.Muted))
	for _, users := range [][]string{id.BlockedBy, id.Muted} {
		for _, user := range users {
			id.excluded[user] = true
		}
	}
	id.renoteMuted = make(map[string]bool, len(id.MutedRenotes))
	for _, user := range id.MutedRenotes {
		id.renoteMuted[user] = true
	}
	id.BlockedBy, id.Muted, id.MutedRenotes = nil, nil, nil
	return authResult{identity: id}
}

func (a *clientAuth) verify(ctx context.Context, c clientCredentials) (authResult, uint64) {
	data, _ := json.Marshal(c)
	key := sha256.Sum256(data)
	for {
		a.mu.Lock()
		generation := a.generation
		if c.Token == nil && !c.ClientAPI && a.allowGuest && (a.url == "" || !a.redisReady) {
			a.mu.Unlock()
			return authResult{identity: identity{OK: true}}, generation
		}
		if a.url == "" || !a.redisReady {
			a.mu.Unlock()
			return authResult{status: 503}, generation
		}
		if entry, ok := a.cache[key]; ok && time.Now().Before(entry.until) {
			a.mu.Unlock()
			return entry.authResult, generation
		}
		f := a.inflight[key]
		if f == nil {
			if len(a.inflight) >= 128 {
				a.mu.Unlock()
				return authResult{status: 503}, generation
			}
			f = &authFlight{done: make(chan struct{}), generation: generation}
			a.inflight[key] = f
			go a.complete(key, data, c, f, generation)
		}
		a.mu.Unlock()
		select {
		case <-ctx.Done():
			return authResult{status: 503}, generation
		case <-f.done:
			if f.generation == generation && a.current(generation) {
				if (f.status == 401 || f.status == 503) && a.allowGuest && c.Token == nil && !c.ClientAPI {
					return authResult{identity: identity{OK: true}}, generation
				}
				return f.authResult, generation
			}
		}
	}
}

func (a *clientAuth) complete(key [sha256.Size]byte, data []byte, c clientCredentials, f *authFlight, generation uint64) {
	f.authResult = a.fetch(data, c)
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.inflight, key)
	if generation == a.generation && f.OK {
		if len(a.cache) >= 4096 {
			for old := range a.cache {
				delete(a.cache, old)
				break
			}
		}
		a.cache[key] = authEntry{authResult: f.authResult, until: time.Now().Add(30 * time.Second)}
	}
	close(f.done)
}

func (a *clientAuth) current(generation uint64) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.generation == generation
}

// The hub holds its connection lock across invalidation and registration.
func (a *clientAuth) invalidate(user, session string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.generation++
	for key, entry := range a.cache {
		if (user == "" || entry.UserID == user) && (session == "" || entry.SessionID == session) {
			delete(a.cache, key)
		}
	}
}

func (a *clientAuth) setReady(ready bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.generation++
	a.redisReady = ready
	clear(a.cache)
}
