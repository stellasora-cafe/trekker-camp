// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package urlpreview

import (
	"html"
	"net/url"
	"strings"
)

type Player struct {
	URL    *string  `json:"url"`
	Width  *int     `json:"width"`
	Height *int     `json:"height"`
	Allow  []string `json:"allow"`
}

type Preview struct {
	Title       *string `json:"title"`
	Icon        *string `json:"icon"`
	Description *string `json:"description"`
	Thumbnail   *string `json:"thumbnail"`
	Sitename    *string `json:"sitename"`
	Player      Player  `json:"player"`
	Sensitive   bool    `json:"sensitive"`
	ActivityPub *string `json:"activityPub"`
}

func space(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' }

// nextTag consumes a start or end tag, respecting quoted attribute values.
func nextTag(s string) (string, map[string]string, string) {
	i := 0
	for i < len(s) && !space(s[i]) && s[i] != '>' && (i == 0 || s[i] != '/') {
		i++
	}
	name := strings.ToLower(s[:i])
	attrs := map[string]string{}
	for i < len(s) {
		if s[i] == '>' {
			return name, attrs, s[i+1:]
		}
		if space(s[i]) || s[i] == '/' {
			i++
			continue
		}
		start := i
		for i < len(s) && !space(s[i]) && !strings.ContainsRune("=/>", rune(s[i])) {
			i++
		}
		if start == i {
			i++
			continue
		}
		key := strings.ToLower(s[start:i])
		for i < len(s) && space(s[i]) {
			i++
		}
		val := ""
		if i < len(s) && s[i] == '=' {
			i++
			for i < len(s) && space(s[i]) {
				i++
			}
			if i < len(s) && (s[i] == '"' || s[i] == '\'') {
				quote := s[i]
				i++
				start = i
				for i < len(s) && s[i] != quote {
					i++
				}
				val = s[start:i]
				if i < len(s) {
					i++
				}
			} else {
				start = i
				for i < len(s) && !space(s[i]) && s[i] != '>' {
					i++
				}
				val = s[start:i]
			}
		}
		if _, ok := attrs[key]; !ok {
			attrs[key] = strings.TrimSpace(html.UnescapeString(val))
		}
	}
	return "", nil, ""
}

func rawText(s, name string) (string, string) {
	for i := 0; i < len(s); {
		n := strings.Index(s[i:], "</")
		if n < 0 {
			break
		}
		i += n + 2
		end := i + len(name)
		if end < len(s) && strings.EqualFold(s[i:end], name) && (s[end] == '>' || space(s[end])) {
			_, _, rest := nextTag(s[i-1:])
			return s[:i-2], rest
		}
	}
	return s, ""
}

func Parse(s string, base *url.URL) Preview {
	meta := map[string]string{}
	var icon *string
	resolve := func(v string) *string {
		if v == "" {
			return nil
		}
		u, err := base.Parse(v)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
			return nil
		}
		result := u.String()
		return &result
	}
head:
	for len(s) > 0 {
		i := strings.IndexByte(s, '<')
		if i < 0 {
			break
		}
		s = s[i+1:]
		if strings.HasPrefix(s, "!--") {
			_, s, _ = strings.Cut(s[3:], "-->")
			continue
		}
		name, a, rest := nextTag(s)
		s = rest
		switch name {
		case "body", "/head", "/html", "div", "main", "p", "article", "h1", "img", "a":
			break head
		case "title", "script", "style", "noscript", "textarea":
			var content string
			content, s = rawText(s, name)
			if name == "title" && meta["title"] == "" {
				meta["title"] = strings.TrimSpace(html.UnescapeString(content))
			}
		case "link":
			for _, rel := range strings.Fields(strings.ToLower(a["rel"])) {
				if icon == nil && (rel == "icon" || rel == "apple-touch-icon") {
					icon = resolve(a["href"])
				}
			}
		case "meta":
			k := strings.ToLower(a["property"])
			if k == "" {
				k = strings.ToLower(a["name"])
			}
			switch k {
			case "og:title", "twitter:title", "og:description", "twitter:description", "description", "og:image", "twitter:image", "og:site_name":
				if meta[k] == "" {
					meta[k] = a["content"]
				}
			}
		}
	}
	first := func(keys ...string) *string {
		for _, key := range keys {
			if v := meta[key]; v != "" {
				return &v
			}
		}
		return nil
	}
	p := Preview{Title: first("og:title", "twitter:title", "title"), Description: first("og:description", "twitter:description", "description"), Sitename: first("og:site_name"), Icon: icon, Player: Player{Allow: []string{}}}
	p.Thumbnail = resolve(meta["og:image"])
	if p.Thumbnail == nil {
		p.Thumbnail = resolve(meta["twitter:image"])
	}
	return p
}
