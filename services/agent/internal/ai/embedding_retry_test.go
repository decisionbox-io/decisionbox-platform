package ai

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
)

// retryFakeEmbedder scripts a deterministic sequence of Embed
// outcomes so a test can pin exactly how many upstream calls one
// logical call becomes. Past the end of the script it keeps
// returning the last scripted outcome, so an "always fails" case
// needs one entry, not one per attempt.
type retryFakeEmbedder struct {
	calls     int64
	lastTexts []string
	scripted  []embedScript
	// onCall runs before the scripted outcome is returned, so a
	// test can cancel the parent context from inside the call.
	onCall func()
}

type embedScript struct {
	vectors [][]float64
	err     error
}

func (f *retryFakeEmbedder) Embed(_ context.Context, texts []string) ([][]float64, error) {
	idx := int(atomic.AddInt64(&f.calls, 1) - 1)
	f.lastTexts = texts
	if f.onCall != nil {
		f.onCall()
	}
	if len(f.scripted) == 0 {
		return nil, nil
	}
	if idx >= len(f.scripted) {
		idx = len(f.scripted) - 1
	}
	s := f.scripted[idx]
	return s.vectors, s.err
}

func (f *retryFakeEmbedder) Dimensions() int                  { return 3 }
func (f *retryFakeEmbedder) ModelName() string                { return "fake-embed-model" }
func (f *retryFakeEmbedder) Validate(_ context.Context) error { return errors.New("validate-sentinel") }

// fastRetryEmbedder builds the decorator with a 1ms base backoff
// so the retry loop does not spend real seconds in tests. It
// bypasses WithEmbeddingRetry's env read on purpose: the backoff
// is not operator-tunable, so a test cannot shorten it from the
// environment the way the LLM retry tests do.
func fastRetryEmbedder(inner goembedding.Provider, maxAttempts int) goembedding.Provider {
	return &retryingEmbedder{inner: inner, maxAttempts: maxAttempts, baseBackoff: time.Millisecond}
}

// TestEmbeddingRetry_FailsOnceThenSucceeds is the motivating case:
// the GOAWAY that cost one analysis area its whole consolidation
// pass. One logical call becomes two upstream calls, and the
// vectors come back intact — the caller cannot tell a retry
// happened.
func TestEmbeddingRetry_FailsOnceThenSucceeds(t *testing.T) {
	want := [][]float64{{0.1, 0.2, 0.3}, {0.4, 0.5, 0.6}}
	inner := &retryFakeEmbedder{scripted: []embedScript{
		{err: errors.New("openai embedding: failed to read response: http2: server sent GOAWAY and closed the connection")},
		{vectors: want},
	}}

	got, err := fastRetryEmbedder(inner, 3).Embed(context.Background(), []string{"a", "b"})
	if err != nil {
		t.Fatalf("expected success after one retry; got %v", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 2 {
		t.Errorf("embedder called %d times, want 2", calls)
	}
	if len(got) != len(want) {
		t.Fatalf("got %d vectors, want %d", len(got), len(want))
	}
	for i := range want {
		for j := range want[i] {
			if got[i][j] != want[i][j] {
				t.Fatalf("vector %d differs at %d: got %v, want %v", i, j, got[i], want[i])
			}
		}
	}
}

// TestEmbeddingRetry_PassesTextsThroughUnchanged pins that the
// retry re-issues the SAME batch. The phases pass a deduplicated
// slice and then index the returned vectors positionally against
// it, so a retry that reordered or trimmed the batch would attach
// the wrong vector to a finding.
func TestEmbeddingRetry_PassesTextsThroughUnchanged(t *testing.T) {
	inner := &retryFakeEmbedder{scripted: []embedScript{
		{err: errors.New("connection reset by peer")},
		{vectors: [][]float64{{1}, {2}, {3}}},
	}}

	texts := []string{"first", "second", "third"}
	if _, err := fastRetryEmbedder(inner, 2).Embed(context.Background(), texts); err != nil {
		t.Fatalf("expected success after one retry; got %v", err)
	}
	if len(inner.lastTexts) != len(texts) {
		t.Fatalf("retry sent %d texts, want %d", len(inner.lastTexts), len(texts))
	}
	for i := range texts {
		if inner.lastTexts[i] != texts[i] {
			t.Errorf("retry sent texts[%d]=%q, want %q", i, inner.lastTexts[i], texts[i])
		}
	}
}

// TestEmbeddingRetry_AlwaysFails_BoundedAndErrorUnchanged covers
// the permanent failure: the attempt budget bounds it, and the
// provider's own error reaches the caller unwrapped so the
// phase's existing warning reads exactly as it does today.
func TestEmbeddingRetry_AlwaysFails_BoundedAndErrorUnchanged(t *testing.T) {
	sentinel := errors.New("openai embedding: 401 invalid api key")
	inner := &retryFakeEmbedder{scripted: []embedScript{{err: sentinel}}}

	_, err := fastRetryEmbedder(inner, 3).Embed(context.Background(), []string{"a"})
	if !errors.Is(err, sentinel) {
		t.Fatalf("error should surface unchanged; got %v", err)
	}
	if err.Error() != sentinel.Error() {
		t.Errorf("error was rewritten: got %q, want %q", err.Error(), sentinel.Error())
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 3 {
		t.Errorf("embedder called %d times, want 3 (the attempt budget)", calls)
	}
}

// TestEmbeddingRetry_SingleAttemptBudgetDisablesRetry pins the
// off switch: EMBEDDING_RETRY_MAX_ATTEMPTS=1 restores exactly the
// single-shot behaviour that predates this decorator.
func TestEmbeddingRetry_SingleAttemptBudgetDisablesRetry(t *testing.T) {
	inner := &retryFakeEmbedder{scripted: []embedScript{{err: errors.New("boom")}}}

	if _, err := fastRetryEmbedder(inner, 1).Embed(context.Background(), []string{"a"}); err == nil {
		t.Fatal("expected the failure to surface")
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 1 {
		t.Errorf("embedder called %d times, want 1", calls)
	}
}

// TestEmbeddingRetry_ParentContextCancelled_NoRetry pins that a
// cancelled run is not kept alive by the retry budget: the loop
// makes no second attempt and reports the cancellation rather
// than the upstream error that happened to fire alongside it.
func TestEmbeddingRetry_ParentContextCancelled_NoRetry(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	inner := &retryFakeEmbedder{scripted: []embedScript{{err: errors.New("openai embedding: GOAWAY")}}}
	_, err := fastRetryEmbedder(inner, 3).Embed(ctx, []string{"a"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 1 {
		t.Errorf("embedder called %d times, want 1 — a cancelled parent must not be retried", calls)
	}
}

// TestEmbeddingRetry_ParentContextExpired_NoRetry is the other
// flavour of a dead parent: the run's own duration cap fired.
// It must behave like cancellation, not like a transient failure.
func TestEmbeddingRetry_ParentContextExpired_NoRetry(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
	defer cancel()
	<-ctx.Done()

	inner := &retryFakeEmbedder{scripted: []embedScript{{err: errors.New("context deadline exceeded")}}}
	_, err := fastRetryEmbedder(inner, 3).Embed(ctx, []string{"a"})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 1 {
		t.Errorf("embedder called %d times, want 1", calls)
	}
}

// TestEmbeddingRetry_CancelDuringBackoff_BailsImmediately pins
// that the backoff sleep is context-aware. A run cancelled while
// the decorator is waiting out a backoff must not sit on the
// timer: with a long base backoff the test would block for
// seconds if the select on ctx.Done() were missing.
func TestEmbeddingRetry_CancelDuringBackoff_BailsImmediately(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var cancelledAfterFirst atomic.Bool
	inner := &retryFakeEmbedder{
		scripted: []embedScript{{err: errors.New("transient")}},
		onCall: func() {
			// Cancel from inside the call, so the parent context
			// is still healthy when the decorator checks it and
			// dies while the backoff timer is running.
			if cancelledAfterFirst.CompareAndSwap(false, true) {
				go func() {
					time.Sleep(10 * time.Millisecond)
					cancel()
				}()
			}
		},
	}

	decorated := &retryingEmbedder{inner: inner, maxAttempts: 3, baseBackoff: 30 * time.Second}
	done := make(chan error, 1)
	go func() {
		_, err := decorated.Embed(ctx, []string{"a"})
		done <- err
	}()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Embed did not return promptly after cancellation — the backoff sleep ignores ctx.Done()")
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 1 {
		t.Errorf("embedder called %d times, want 1", calls)
	}
}

// TestEmbeddingRetry_PassThroughMethods pins that everything but
// Embed delegates untouched — a wrapped provider must report the
// same dimensions and model name, because both are written
// alongside the vectors for migration tracking.
func TestEmbeddingRetry_PassThroughMethods(t *testing.T) {
	inner := &retryFakeEmbedder{}
	decorated := fastRetryEmbedder(inner, 3)

	if got := decorated.Dimensions(); got != inner.Dimensions() {
		t.Errorf("Dimensions() = %d, want %d", got, inner.Dimensions())
	}
	if got := decorated.ModelName(); got != inner.ModelName() {
		t.Errorf("ModelName() = %q, want %q", got, inner.ModelName())
	}
	err := decorated.Validate(context.Background())
	if err == nil || err.Error() != "validate-sentinel" {
		t.Errorf("Validate() = %v, want the inner provider's error verbatim", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 0 {
		t.Errorf("pass-through methods issued %d Embed calls, want 0", calls)
	}
}

// TestWithEmbeddingRetry_NilProviderStaysNil is load-bearing: "no
// embedding provider configured" is a supported state the agent
// tests for with `== nil` in a dozen places, and a decorator
// around nothing would pass every one of those checks and panic
// on first use.
func TestWithEmbeddingRetry_NilProviderStaysNil(t *testing.T) {
	if got := WithEmbeddingRetry(nil); got != nil {
		t.Fatalf("WithEmbeddingRetry(nil) = %#v, want a nil interface", got)
	}
}

// TestWithEmbeddingRetry_HonoursEnvBudget covers the operator
// knob: the env var sets the attempt budget, and a value below 1
// is floored rather than turning the loop into a no-call.
func TestWithEmbeddingRetry_HonoursEnvBudget(t *testing.T) {
	cases := []struct {
		name string
		env  string
		want int
	}{
		{"unset_uses_default", "", DefaultEmbeddingRetryMaxAttempts},
		{"widened", "5", 5},
		{"disabled", "1", 1},
		{"zero_floors_to_one", "0", 1},
		{"negative_floors_to_one", "-3", 1},
		{"unparseable_uses_default", "lots", DefaultEmbeddingRetryMaxAttempts},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv(EmbeddingRetryMaxAttemptsEnv, c.env)
			decorated, ok := WithEmbeddingRetry(&retryFakeEmbedder{}).(*retryingEmbedder)
			if !ok {
				t.Fatal("WithEmbeddingRetry returned something other than the decorator")
			}
			if decorated.maxAttempts != c.want {
				t.Errorf("maxAttempts = %d, want %d", decorated.maxAttempts, c.want)
			}
			if decorated.baseBackoff != DefaultEmbeddingRetryBaseBackoff {
				t.Errorf("baseBackoff = %v, want %v", decorated.baseBackoff, DefaultEmbeddingRetryBaseBackoff)
			}
		})
	}
}

// TestBoundedErrorForLog pins that the retry warning can't carry an
// unbounded provider error. Several embedding providers quote the raw
// response body into the error (openai reads up to 40 MiB before
// quoting it), and the subprocess runner reads agent stderr with a
// 512 KiB-per-line scanner: one oversized line stops that pump and the
// agent blocks on its next write, past any context.
func TestBoundedErrorForLog(t *testing.T) {
	t.Run("nil", func(t *testing.T) {
		if got := boundedErrorForLog(nil); got != "" {
			t.Errorf("got %q, want empty", got)
		}
	})

	t.Run("short_error_untouched", func(t *testing.T) {
		err := errors.New("openai embedding: API error (HTTP 502)")
		if got := boundedErrorForLog(err); got != err.Error() {
			t.Errorf("got %q, want %q", got, err.Error())
		}
	})

	t.Run("large_body_clipped", func(t *testing.T) {
		body := strings.Repeat("<html>gateway</html>", 1<<16) // ~1.3 MB
		err := fmt.Errorf("openai embedding: API error (HTTP 502): %s", body)
		got := boundedErrorForLog(err)
		if len(got) > maxLoggedErrorBytes+64 {
			t.Errorf("logged error is %d bytes, want at most ~%d", len(got), maxLoggedErrorBytes)
		}
		if !strings.HasPrefix(got, "openai embedding: API error (HTTP 502): <html>") {
			t.Errorf("the start of the message must survive; got %q", got[:60])
		}
		if !strings.Contains(got, "bytes truncated") {
			t.Errorf("the dropped size must be reported; got the tail %q", got[len(got)-40:])
		}
	})

	t.Run("clips_on_a_rune_boundary", func(t *testing.T) {
		// A multi-byte rune straddling the cut must not be halved — zap
		// would then emit an invalid UTF-8 log line. The rune is three
		// bytes and maxLoggedErrorBytes is not a multiple of three, so
		// the cut lands INSIDE a character: with the boundary walk-back
		// removed this case fails, which a two-byte rune would not do.
		if maxLoggedErrorBytes%3 == 0 {
			t.Fatalf("maxLoggedErrorBytes (%d) is a multiple of 3, so this case no longer splits a rune", maxLoggedErrorBytes)
		}
		err := errors.New(strings.Repeat("€", maxLoggedErrorBytes))
		got := boundedErrorForLog(err)
		if !utf8.ValidString(got) {
			t.Errorf("clipped message is not valid UTF-8: %q", got)
		}
		head, _, _ := strings.Cut(got, "…")
		if len(head) >= maxLoggedErrorBytes {
			t.Errorf("kept %d bytes, want fewer than %d — the cut was not walked back to a boundary", len(head), maxLoggedErrorBytes)
		}
		if len(head)%3 != 0 {
			t.Errorf("kept %d bytes, which is not a whole number of 3-byte runes", len(head))
		}
	})

	t.Run("masks_an_echoed_credential", func(t *testing.T) {
		// Some gateways echo the request headers into a 4xx body and the
		// providers quote that body verbatim, so the logged field must
		// not carry a bearer token — the runner tails agent logs into
		// the dashboard.
		err := errors.New(`litellm embedding: API error (HTTP 401): {"request":{"headers":{"authorization":"Bearer sk-live-abcdef0123456789"}}}`)
		got := boundedErrorForLog(err)
		if strings.Contains(got, "sk-live-abcdef0123456789") {
			t.Errorf("the logged field still carries the credential: %q", got)
		}
		if !strings.Contains(got, "[REDACTED]") {
			t.Errorf("want the credential masked, got %q", got)
		}
		if !strings.Contains(got, "HTTP 401") {
			t.Errorf("masking must leave the diagnostic intact, got %q", got)
		}
	})

	t.Run("masks_before_clipping", func(t *testing.T) {
		// Clipping first would leave the head of a key in the part that
		// is kept. Put the credential just inside the cut and pad past
		// it, so a clip-then-mask order would expose a prefix of it.
		key := "sk-live-" + strings.Repeat("9", 64)
		err := fmt.Errorf("litellm embedding: API error (HTTP 401): authorization: Bearer %s%s", key, strings.Repeat("-", maxLoggedErrorBytes))
		got := boundedErrorForLog(err)
		if strings.Contains(got, "sk-live-9") {
			t.Errorf("a prefix of the credential survived the clip: %q", got[:200])
		}
	})

	t.Run("returned_error_is_not_truncated", func(t *testing.T) {
		// The clip is for the log field only: a caller that logs the
		// returned error itself still gets the provider's full text.
		sentinel := fmt.Errorf("openai embedding: %s", strings.Repeat("x", maxLoggedErrorBytes*2))
		inner := &retryFakeEmbedder{scripted: []embedScript{{err: sentinel}}}
		_, err := fastRetryEmbedder(inner, 2).Embed(context.Background(), []string{"a"})
		if err == nil || err.Error() != sentinel.Error() {
			t.Error("the error returned to the caller must be the provider's own, in full")
		}
	})
}
