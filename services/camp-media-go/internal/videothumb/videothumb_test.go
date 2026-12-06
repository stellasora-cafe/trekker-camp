// SPDX-FileCopyrightText: syuilo and misskey-project
// SPDX-License-Identifier: AGPL-3.0-only

package videothumb

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type runnerFunc func(context.Context, string, string, string) error

func (f runnerFunc) Frame(c context.Context, i, o, s string) error { return f(c, i, o, s) }
func openVideo(context.Context) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("video")), nil
}

func TestFallbackAndCleanup(t *testing.T) {
	var seeks, paths []string
	runner := runnerFunc(func(ctx context.Context, in, out, seek string) error {
		data, err := os.ReadFile(in)
		if err != nil || string(data) != "video" {
			t.Fatalf("download: %s %v", data, err)
		}
		paths = []string{in, out}
		seeks = append(seeks, seek)
		if seek == "00:00:01" {
			return nil
		}
		return os.WriteFile(out, []byte("jpeg frame"), 0600)
	})
	data, err := New(runner, 1, time.Second, 32).Generate(context.Background(), openVideo)
	if err != nil || string(data) != "jpeg frame" || !slices.Equal(seeks, []string{"00:00:01", "00:00:00"}) {
		t.Fatalf("seeks=%v data=%q err=%v", seeks, data, err)
	}
	for _, p := range paths {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("temporary file survived", p)
		}
	}
}

func TestSizeAndMissingBinary(t *testing.T) {
	r := FFmpeg(filepath.Join(t.TempDir(), "missing-ffmpeg"))
	for _, tc := range []struct {
		limit int64
		want  error
	}{{4, ErrTooLarge}, {5, ErrUnavailable}} {
		_, err := New(r, 1, time.Second, tc.limit).Generate(context.Background(), openVideo)
		if !errors.Is(err, tc.want) {
			t.Fatalf("got %v, want %v", err, tc.want)
		}
	}
}

func TestJobDeadlineBoundsDownloadQueue(t *testing.T) {
	entered := make(chan struct{})
	r := runnerFunc(func(ctx context.Context, _, _, _ string) error {
		close(entered)
		<-ctx.Done()
		return ctx.Err()
	})
	gen := New(r, 1, time.Second, 32)
	done := make(chan error, 1)
	go func() { _, err := gen.Generate(context.Background(), openVideo); done <- err }()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("job did not start")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	_, err := gen.Generate(ctx, func(context.Context) (io.ReadCloser, error) {
		t.Fatal("queued job started downloading")
		return nil, nil
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if err = <-done; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}
