// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package imgproc

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/url"
)

const maxPixels = 40_000_000

var ErrPixels = errors.New("image exceeds pixel limit")

type Options struct {
	Limit  int
	Static bool
}

func FromQuery(q url.Values) Options {
	o := Options{Static: q.Get("static") == "1"}
	switch {
	case q.Get("emoji") == "1":
		o.Limit = 128
	case q.Get("avatar") == "1":
		o.Limit = 320
	case q.Get("thumbnail") == "1" || q.Get("preview") == "1":
		o.Limit = 512
	}
	return o
}

func scale(x, numerator, denominator int) int {
	return int(int64(x) * int64(numerator) / int64(denominator))
}

func (o Options) Apply(data []byte, mime string) ([]byte, string, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if errors.Is(err, image.ErrFormat) && mime != "image/png" && mime != "image/jpeg" && mime != "image/gif" {
		return data, mime, nil
	}
	if err != nil {
		return nil, "", err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > maxPixels/cfg.Height {
		return nil, "", ErrPixels
	}

	w, h := cfg.Width, cfg.Height
	if longest := max(w, h); o.Limit > 0 && longest > o.Limit {
		w = max(1, scale(w, o.Limit, longest))
		h = max(1, scale(h, o.Limit, longest))
	} else if !o.Static {
		return data, "image/" + format, nil
	}
	if format == "gif" && !o.Static {
		out, err := resizeGIF(data, cfg, w, h)
		return out, "image/gif", err
	}

	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, "", err
	}
	var result image.Image = src
	if w != cfg.Width || h != cfg.Height || src.Bounds() != image.Rect(0, 0, w, h) {
		dst := image.NewNRGBA(image.Rect(0, 0, w, h))
		for y := 0; y < h; y++ {
			for x := 0; x < w; x++ {
				sx, sy := scale(x, cfg.Width, w), scale(y, cfg.Height, h)
				if image.Pt(sx, sy).In(src.Bounds()) {
					dst.Set(x, y, src.At(sx, sy))
				}
			}
		}
		result = dst
	}

	var out bytes.Buffer
	if format == "jpeg" {
		err = jpeg.Encode(&out, result, &jpeg.Options{Quality: 85})
		return out.Bytes(), "image/jpeg", err
	}
	err = png.Encode(&out, result)
	return out.Bytes(), "image/png", err
}

func resizeGIF(data []byte, cfg image.Config, w, h int) ([]byte, error) {
	if err := checkGIFFrames(data); err != nil {
		return nil, err
	}
	g, err := gif.DecodeAll(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	// Map frame edges into the scaled logical screen, retaining disposal and delay.
	ceil := func(x, n, den int) int {
		return int((int64(x)*int64(n) + int64(den) - 1) / int64(den))
	}
	for i, src := range g.Image {
		b := src.Bounds()
		rect := image.Rect(ceil(b.Min.X, w, cfg.Width), ceil(b.Min.Y, h, cfg.Height),
			ceil(b.Max.X, w, cfg.Width), ceil(b.Max.Y, h, cfg.Height))
		if rect.Empty() {
			g.Image[i] = image.NewPaletted(image.Rect(0, 0, 1, 1), color.Palette{color.Transparent, color.Black})
			g.Disposal[i] = gif.DisposalNone
			continue
		}
		dst := image.NewPaletted(rect, src.Palette)
		for y := rect.Min.Y; y < rect.Max.Y; y++ {
			for x := rect.Min.X; x < rect.Max.X; x++ {
				dst.SetColorIndex(x, y, src.ColorIndexAt(scale(x, cfg.Width, w), scale(y, cfg.Height, h)))
			}
		}
		g.Image[i] = dst
	}
	g.Config.Width, g.Config.Height = w, h
	var out bytes.Buffer
	err = gif.EncodeAll(&out, g)
	return out.Bytes(), err
}

// DecodeAll retains every frame. Count image descriptors before allocating pixel buffers.
func checkGIFFrames(data []byte) error {
	if len(data) < 13 {
		return io.ErrUnexpectedEOF
	}
	tableSize := func(flags byte) int {
		if flags&0x80 == 0 {
			return 0
		}
		return 3 << (1 + (flags & 7))
	}
	pos := 13 + tableSize(data[10])
	budget, frames := maxPixels, 0
	for pos < len(data) {
		switch data[pos] {
		case 0x3b: // Trailer
			return nil
		case 0x21: // Extension block and label
			pos += 2
		case 0x2c: // Image descriptor, local color table, LZW code size
			if pos+10 > len(data) {
				return io.ErrUnexpectedEOF
			}
			w := int(binary.LittleEndian.Uint16(data[pos+5:]))
			h := int(binary.LittleEndian.Uint16(data[pos+7:]))
			frames++
			if w == 0 || h == 0 || w > budget/h || frames > 4096 {
				return ErrPixels
			}
			budget -= w * h
			pos += 11 + tableSize(data[pos+9])
		default:
			return errors.New("invalid GIF block")
		}
		for {
			if pos >= len(data) {
				return io.ErrUnexpectedEOF
			}
			n := int(data[pos])
			pos += 1 + n
			if n == 0 {
				break
			}
		}
	}
	return io.ErrUnexpectedEOF
}
