package startup

import (
	"context"
	"errors"
	"testing"
	"time"
)

// fakeClock replaces sleep and now: each sleep advances the clock instead of
// waiting, and the pauses are recorded.
func fakeClock(t *testing.T) *[]time.Duration {
	t.Helper()
	var pauses []time.Duration
	cur := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	origSleep, origNow := sleep, now
	sleep = func(ctx context.Context, d time.Duration) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		pauses = append(pauses, d)
		cur = cur.Add(d)
		return nil
	}
	now = func() time.Time { return cur }
	t.Cleanup(func() { sleep, now = origSleep, origNow })
	return &pauses
}

func TestRetrySucceedsAfterFailures(t *testing.T) {
	pauses := fakeClock(t)
	calls := 0
	var retried []int
	err := Retry(context.Background(), time.Minute, func(attempt int, _ error, _ time.Duration) {
		retried = append(retried, attempt)
	}, func(context.Context) error {
		calls++
		if calls < 4 {
			return errors.New("connection refused")
		}
		return nil
	})
	if err != nil {
		t.Fatalf("want success, got %v", err)
	}
	if calls != 4 {
		t.Fatalf("want 4 calls, got %d", calls)
	}
	want := []time.Duration{2 * time.Second, 4 * time.Second, 8 * time.Second}
	if len(*pauses) != len(want) {
		t.Fatalf("pauses %v, want %v", *pauses, want)
	}
	for i := range want {
		if (*pauses)[i] != want[i] {
			t.Fatalf("pauses %v, want %v", *pauses, want)
		}
	}
	if len(retried) != 3 || retried[0] != 1 || retried[2] != 3 {
		t.Fatalf("onRetry attempts %v, want [1 2 3]", retried)
	}
}

func TestRetryGivesUpWithLastErrorAfterWait(t *testing.T) {
	pauses := fakeClock(t)
	calls := 0
	err := Retry(context.Background(), 30*time.Second, nil, func(context.Context) error {
		calls++
		return errors.New("still down")
	})
	if err == nil || err.Error() != "still down" {
		t.Fatalf("want the last error, got %v", err)
	}
	var total time.Duration
	for _, p := range *pauses {
		total += p
		if p > 15*time.Second {
			t.Fatalf("a pause above 15s: %v", *pauses)
		}
	}
	if total != 30*time.Second {
		t.Fatalf("paused %v in all, want exactly the 30s wait (%v)", total, *pauses)
	}
	if calls < 4 {
		t.Fatalf("want several attempts inside the wait, got %d", calls)
	}
}

func TestRetryZeroWaitTriesOnce(t *testing.T) {
	fakeClock(t)
	calls := 0
	err := Retry(context.Background(), 0, nil, func(context.Context) error {
		calls++
		return errors.New("down")
	})
	if err == nil || calls != 1 {
		t.Fatalf("want one failed attempt, got calls=%d err=%v", calls, err)
	}
}

func TestRetryStopsWhenContextEnds(t *testing.T) {
	fakeClock(t)
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	err := Retry(ctx, time.Hour, nil, func(context.Context) error {
		calls++
		if calls == 2 {
			cancel()
		}
		return errors.New("down")
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("want context.Canceled, got %v", err)
	}
	if calls != 2 {
		t.Fatalf("want 2 calls, got %d", calls)
	}
}

func TestWaitTimeout(t *testing.T) {
	cases := map[string]time.Duration{
		"":      DefaultWait,
		"90s":   90 * time.Second,
		"0":     0,
		"bogus": DefaultWait,
		"-5s":   DefaultWait,
	}
	for in, want := range cases {
		t.Setenv("STARTUP_DEPENDENCY_WAIT", in)
		if got := WaitTimeout(); got != want {
			t.Errorf("STARTUP_DEPENDENCY_WAIT=%q: got %v, want %v", in, got, want)
		}
	}
}

func TestSleepWaitsOrStopsWithTheContext(t *testing.T) {
	if err := sleep(context.Background(), time.Millisecond); err != nil {
		t.Fatalf("a short sleep should finish, got %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := sleep(ctx, time.Hour); !errors.Is(err, context.Canceled) {
		t.Fatalf("a cancelled context should end the sleep at once, got %v", err)
	}
}

func TestRetryReturnsWhenTheSleepIsCancelled(t *testing.T) {
	origSleep := sleep
	t.Cleanup(func() { sleep = origSleep })
	sleep = func(context.Context, time.Duration) error { return context.Canceled }
	err := Retry(context.Background(), time.Minute, nil, func(context.Context) error { return errors.New("down") })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("want the sleep's error, got %v", err)
	}
}
