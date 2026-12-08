// Package startup helps a service through its first seconds, when a dependency
// it needs may still be starting. A rolling upgrade restarts the API and its
// vector store at the same time, so the API can come up while the store still
// refuses connections. Giving up then leaves the process running without the
// features that depend on the store until someone restarts it; waiting a
// little does not.
package startup

import (
	"context"
	"os"
	"time"
)

// DefaultWait is how long a service waits for a dependency at startup when
// STARTUP_DEPENDENCY_WAIT is not set.
const DefaultWait = 3 * time.Minute

// WaitTimeout returns how long to wait for a dependency at startup:
// STARTUP_DEPENDENCY_WAIT as a Go duration ("90s", "5m"), DefaultWait when it
// is unset or not a valid non-negative duration. Zero means one attempt.
func WaitTimeout() time.Duration {
	v := os.Getenv("STARTUP_DEPENDENCY_WAIT")
	if v == "" {
		return DefaultWait
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < 0 {
		return DefaultWait
	}
	return d
}

// sleep waits for d or until ctx ends. A variable so tests run instantly.
var sleep = func(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// now is the clock. A variable so tests control it.
var now = time.Now

// Retry calls fn until it succeeds or wait has passed, pausing 2s, 4s, 8s and
// then 15s between attempts. onRetry, if not nil, is told about each failed
// attempt that will be retried, with the pause before the next one. Retry
// returns nil on success, fn's last error when the time is up, and ctx's error
// if ctx ends first. With wait 0, fn is called once.
func Retry(ctx context.Context, wait time.Duration, onRetry func(attempt int, err error, next time.Duration), fn func(context.Context) error) error {
	deadline := now().Add(wait)
	pause := 2 * time.Second
	for attempt := 1; ; attempt++ {
		err := fn(ctx)
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		left := deadline.Sub(now())
		if left <= 0 {
			return err
		}
		next := pause
		if next > left {
			next = left
		}
		if onRetry != nil {
			onRetry(attempt, err, next)
		}
		if serr := sleep(ctx, next); serr != nil {
			return serr
		}
		if pause < 15*time.Second {
			pause *= 2
			if pause > 15*time.Second {
				pause = 15 * time.Second
			}
		}
	}
}
