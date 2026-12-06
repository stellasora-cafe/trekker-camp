// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package imgproc

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"net/url"
	"testing"
)

func TestFit(t *testing.T) {
	for _, tc := range []struct {
		flag                        string
		width, height, wantW, wantH int
	}{
		{"avatar", 641, 320, 320, 159}, {"emoji", 128, 640, 25, 128}, {"thumbnail", 600, 1, 512, 1},
		{"preview", 12, 17, 12, 17},
	} {
		t.Run(tc.flag, func(t *testing.T) {
			var src bytes.Buffer
			if err := jpeg.Encode(&src, image.NewRGBA(image.Rect(0, 0, tc.width, tc.height)), nil); err != nil {
				t.Fatal(err)
			}
			opts := FromQuery(url.Values{tc.flag: {"1"}})
			out, typ, err := opts.Apply(src.Bytes(), "image/jpeg")
			if err != nil {
				t.Fatal(err)
			}
			cfg, err := jpeg.DecodeConfig(bytes.NewReader(out))
			if err != nil || typ != "image/jpeg" || cfg.Width != tc.wantW || cfg.Height != tc.wantH {
				t.Fatalf("got %v %s %v", cfg, typ, err)
			}
		})
	}
}

func TestAnimationAndStatic(t *testing.T) {
	bounds := image.Rect(0, 0, 12, 8)
	p := color.Palette{color.Black, color.White}
	first := image.NewPaletted(bounds, p)
	second := image.NewPaletted(bounds, p)
	for i := range second.Pix {
		second.Pix[i] = 1
	}
	var src bytes.Buffer
	if err := gif.EncodeAll(&src, &gif.GIF{Image: []*image.Paletted{first, second}, Delay: []int{2, 4}}); err != nil {
		t.Fatal(err)
	}
	out, typ, err := (Options{Limit: 6}).Apply(src.Bytes(), "image/gif")
	if err != nil {
		t.Fatal(err)
	}
	g, err := gif.DecodeAll(bytes.NewReader(out))
	if err != nil || typ != "image/gif" || len(g.Image) != 2 || g.Config.Width != 6 || g.Delay[1] != 4 || g.Image[1].ColorIndexAt(0, 0) != 1 {
		t.Fatalf("bad animation %v", err)
	}
	out, typ, err = (Options{Static: true}).Apply(src.Bytes(), "image/gif")
	if err != nil {
		t.Fatal(err)
	}
	frame, err := png.Decode(bytes.NewReader(out))
	if err != nil || typ != "image/png" || frame.Bounds() != bounds {
		t.Fatalf("bad first frame %v", err)
	}
	r, _, _, _ := frame.At(0, 0).RGBA()
	if r != 0 {
		t.Fatal("expected black first frame")
	}
}

func TestFormatAndPixelLimits(t *testing.T) {
	o := Options{Limit: 128}
	for _, typ := range []string{"image/webp", "image/avif"} {
		data := []byte("unsupported")
		out, m, err := o.Apply(data, typ)
		if err != nil || m != typ || !bytes.Equal(out, data) {
			t.Fatalf("passthrough %s", typ)
		}
	}
	// Logical screen header alone is sufficient to reject this GIF.
	_, _, err := o.Apply([]byte("GIF89a\xff\xff\xff\xff\x00\x00\x00"), "image/gif")
	if !errors.Is(err, ErrPixels) {
		t.Fatalf("expected pixel limit, got %v", err)
	}
	if _, _, err := o.Apply([]byte("corrupt"), "image/png"); err == nil {
		t.Fatal("accepted corrupt PNG")
	}
}
