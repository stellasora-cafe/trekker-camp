// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package ssrf

import (
	"net/netip"
	"testing"
)

func TestIsBlockedIP(t *testing.T) {
	blocked := []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.5.4",
		"192.168.1.1",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"255.255.255.255",
		"::1",
		"fc00::1",
		"fe80::1",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
	}
	for _, raw := range blocked {
		ip := netip.MustParseAddr(raw)
		if !IsBlockedIP(ip) {
			t.Errorf("expected %s to be blocked", raw)
		}
	}

	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"2606:4700:4700::1111",
	}
	for _, raw := range allowed {
		ip := netip.MustParseAddr(raw)
		if IsBlockedIP(ip) {
			t.Errorf("expected %s to be allowed", raw)
		}
	}
}

func TestValidateURL(t *testing.T) {
	invalid := []string{
		"",
		"ftp://example.com/a.png",
		"javascript:alert(1)",
		"http://user:pass@example.com/a.png",
		"http://localhost/a.png",
		"http://127.0.0.1/a.png",
		"http://169.254.169.254/latest/meta-data/",
		"http://[::1]/a.png",
	}
	for _, raw := range invalid {
		if _, err := ValidateURL(raw, false); err == nil {
			t.Errorf("expected %q to fail validation", raw)
		}
	}

	if _, err := ValidateURL("https://cdn.example.com/image.webp", false); err != nil {
		t.Fatalf("expected valid public HTTPS URL, got %v", err)
	}
}
