// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package videothumb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"
)

var ErrTooLarge = errors.New("video exceeds byte limit")
var ErrUnavailable = errors.New("ffmpeg unavailable")

type Runner interface {
	Frame(ctx context.Context, input, output, seek string) error
}

type FFmpeg string

func (bin FFmpeg) Frame(ctx context.Context, input, output, seek string) error {
	// Only self-contained media containers may read the downloaded file.
	cmd := exec.CommandContext(ctx, string(bin), "-nostdin", "-v", "error", "-y", "-ss", seek,
		"-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,flv,mpeg,mpegts,ogg", "-max_pixels", "40000000", "-threads", "1", "-i", input,
		"-frames:v", "1", "-vf", "scale=min(512\\,iw):-2", "-pix_fmt", "yuvj420p", "-f", "image2", "-vcodec", "mjpeg", output)
	err := cmd.Run()
	if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
		return ErrUnavailable
	}
	return err
}

type Generator struct {
	runner  Runner
	slots   chan struct{}
	timeout time.Duration
	limit   int64
}

func New(r Runner, concurrency int, timeout time.Duration, limit int64) *Generator {
	return &Generator{r, make(chan struct{}, concurrency), timeout, limit}
}

// Generate includes queueing, download and both seek attempts in one deadline.
func (g *Generator) Generate(parent context.Context, open func(context.Context) (io.ReadCloser, error)) ([]byte, error) {
	ctx, cancel := context.WithTimeout(parent, g.timeout)
	defer cancel()
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	body, err := open(ctx)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	in, err := os.CreateTemp("", "camp-video-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(in.Name())
	n, copyErr := io.Copy(in, io.LimitReader(body, g.limit+1))
	closeErr := in.Close()
	if copyErr != nil {
		return nil, copyErr
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if n > g.limit {
		return nil, ErrTooLarge
	}
	out, err := os.CreateTemp("", "camp-frame-*.jpg")
	if err != nil {
		return nil, err
	}
	defer os.Remove(out.Name())
	if err := out.Close(); err != nil {
		return nil, err
	}
	for _, seek := range []string{"00:00:01", "00:00:00"} {
		err = g.runner.Frame(ctx, in.Name(), out.Name(), seek)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, ErrUnavailable) {
			return nil, err
		}
		info, statErr := os.Stat(out.Name())
		if statErr != nil {
			return nil, statErr
		}
		if info.Size() == 0 && seek == "00:00:01" {
			continue
		}
		if err != nil {
			return nil, err
		}
		if info.Size() == 0 {
			return nil, fmt.Errorf("ffmpeg produced no frame")
		}
		if info.Size() > g.limit {
			return nil, ErrTooLarge
		}
		return os.ReadFile(out.Name())
	}
	return nil, errors.New("no video frame")
}
