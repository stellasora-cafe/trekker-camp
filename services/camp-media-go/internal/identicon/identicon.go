// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package identicon

import (
	"bytes"
	"crypto/sha256"
	"image"
	"image/color"
	"image/png"
	"math"
)

// GeneratePNG renders a deterministic symmetric 5x5 identicon PNG for seed.
func GeneratePNG(seed string, size int) ([]byte, error) {
	if size < 32 {
		size = 32
	} else if size > 512 {
		size = 512
	}

	sum := sha256.Sum256([]byte(seed))

	// Vivid foreground derived from hash bytes; neutral soft background.
	hue := float64(uint16(sum[0])<<8|uint16(sum[1])) / 65535.0 * 360.0
	sat := 0.55 + (float64(sum[2])/255.0)*0.25
	lit := 0.45 + (float64(sum[3])/255.0)*0.15
	fg := hslToRGBA(hue, sat, lit)
	bg := color.RGBA{R: 242, G: 244, B: 247, A: 255}

	img := image.NewRGBA(image.Rect(0, 0, size, size))
	// Fill background.
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			img.SetRGBA(x, y, bg)
		}
	}

	// 5x5 grid with 1-cell margin => 7 virtual cells across.
	const grid = 5
	const total = grid + 2
	cell := size / total
	offset := (size - cell*grid) / 2

	// 15 independent cells (left 3 columns mirrored across center column).
	bitIdx := 0
	for row := 0; row < grid; row++ {
		for col := 0; col < 3; col++ {
			b := sum[4+(bitIdx/8)]
			on := (b>>(bitIdx%8))&1 == 1
			bitIdx++
			if !on {
				continue
			}
			fillCell(img, offset+col*cell, offset+row*cell, cell, fg)
			mirrorCol := grid - 1 - col
			if mirrorCol != col {
				fillCell(img, offset+mirrorCol*cell, offset+row*cell, cell, fg)
			}
		}
	}

	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func fillCell(img *image.RGBA, x0, y0, cell int, c color.RGBA) {
	bounds := img.Bounds()
	for y := y0; y < y0+cell && y < bounds.Max.Y; y++ {
		for x := x0; x < x0+cell && x < bounds.Max.X; x++ {
			img.SetRGBA(x, y, c)
		}
	}
}

func hslToRGBA(h, s, l float64) color.RGBA {
	c := (1 - math.Abs(2*l-1)) * s
	hp := h / 60.0
	x := c * (1 - math.Abs(math.Mod(hp, 2)-1))
	var r1, g1, b1 float64
	switch {
	case hp < 1:
		r1, g1, b1 = c, x, 0
	case hp < 2:
		r1, g1, b1 = x, c, 0
	case hp < 3:
		r1, g1, b1 = 0, c, x
	case hp < 4:
		r1, g1, b1 = 0, x, c
	case hp < 5:
		r1, g1, b1 = x, 0, c
	default:
		r1, g1, b1 = c, 0, x
	}
	m := l - c/2
	return color.RGBA{
		R: uint8(math.Round((r1 + m) * 255)),
		G: uint8(math.Round((g1 + m) * 255)),
		B: uint8(math.Round((b1 + m) * 255)),
		A: 255,
	}
}
