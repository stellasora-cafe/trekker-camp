// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package urlpreview

import (
	"encoding/json"
	"net/url"
	"testing"
)

func TestHeadMetadata(t *testing.T) {
	base, _ := url.Parse("https://example.org/news/post")
	p := Parse(`<!DOCTYPE html><HTML><HEAD>
 <!-- <meta property="og:title" content="comment"> -->
 <script>"<meta property=og:title content=script>"</script>
 <style> <meta property=og:title content=style> </style>
 <title>Page &amp; Site</title>
 <meta name="twitter:title" content="Twitter"><META CONTENT='Open > Graph &amp; Co' PROPERTY="og:title">
 <meta name=description content=generic><meta name=twitter:description content='Card'>
 <link rel="shortcut ICON" href="../logo.png?a=1&amp;b=2">
 <meta property=og:site_name content='Example'><meta property=og:image content="javascript:void(0)">
 <meta name=twitter:image content=images/cover.jpg>
 </head><body><meta property=og:description content=body>`, base)
	for _, v := range []struct {
		got  *string
		want string
	}{
		{p.Title, "Open > Graph & Co"}, {p.Sitename, "Example"}, {p.Icon, "https://example.org/logo.png?a=1&b=2"},
		{p.Description, "Card"}, {p.Thumbnail, "https://example.org/news/images/cover.jpg"},
	} {
		if v.got == nil || *v.got != v.want {
			t.Errorf("missing %q in %+v", v.want, p)
		}
	}
}

func TestFallbacksAndSchema(t *testing.T) {
	base, _ := url.Parse("https://example.org/")
	p := Parse(`<title>Title &lt;3</title><meta name=description content=' info '><link rel=apple-touch-icon href=/a>`, base)
	if p.Title == nil || *p.Title != "Title <3" || p.Description == nil || *p.Description != "info" || p.Icon == nil || *p.Icon != "https://example.org/a" {
		t.Fatal(p)
	}
	for _, doc := range []string{"", "<!-- unterminated", "<meta name='description' content='", "<body><title>ignored"} {
		data, err := json.Marshal(Parse(doc, base))
		const want = `{"title":null,"icon":null,"description":null,"thumbnail":null,"sitename":null,"player":{"url":null,"width":null,"height":null,"allow":[]},"sensitive":false,"activityPub":null}`
		if err != nil || string(data) != want {
			t.Fatalf("%q: %s %v", doc, data, err)
		}
	}
}
