// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ssrf

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
)

func TestDialRechecksDNS(t *testing.T) {
	var calls atomic.Int32
	p := Policy{lookup: func(context.Context, string, string) ([]netip.Addr, error) {
		if calls.Add(1) == 1 {
			return []netip.Addr{netip.MustParseAddr("8.8.8.8")}, nil
		}
		return []netip.Addr{netip.MustParseAddr("8.8.8.8"), netip.MustParseAddr("127.0.0.1")}, nil
	}}
	const target = "http://receiver.invalid/hook"
	if err := p.Validate(context.Background(), target); err != nil {
		t.Fatal(err)
	}
	client := p.Client()
	defer client.CloseIdleConnections()
	if _, err := client.Get(target); err == nil || calls.Load() != 2 {
		t.Fatal("expected rejection before connecting", err, calls.Load())
	}
}

func TestRestrictedRanges(t *testing.T) {
	for _, s := range []string{"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.127.0.1", "169.254.169.254", "0.1.2.3", "224.1.2.3", "::", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::"} {
		if public(netip.MustParseAddr(s)) {
			t.Fatal(s)
		}
	}
	for _, s := range []string{"8.8.8.8", "2606:4700:4700::1111"} {
		if !public(netip.MustParseAddr(s)) {
			t.Fatal(s)
		}
	}
}

func TestValidationAndDialPolicy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/private", 302)
	}))
	defer srv.Close()
	p := Policy{}
	for _, raw := range []string{srv.URL, "file:///etc/file", "http://user@example.org", "http://[::1]"} {
		if p.Validate(context.Background(), raw) == nil {
			t.Fatal(raw)
		}
	}
	client := p.Client()
	defer client.CloseIdleConnections()
	if _, err := client.Get(srv.URL); err == nil {
		t.Fatal("dial permitted private IP")
	}
	local := Policy{AllowPrivateUpstream: true}.Client()
	defer local.CloseIdleConnections()
	res, err := local.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 302 {
		t.Fatal(res.Status)
	}
}
