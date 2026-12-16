package ai

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

// TestFitsBeforeDeadline pins the predicate that decides whether
// another attempt is affordable, deterministically — the loop test
// below can only exercise it through real clocks.
func TestFitsBeforeDeadline(t *testing.T) {
	t.Run("no_deadline_always_fits", func(t *testing.T) {
		if !fitsBeforeDeadline(context.Background(), time.Hour) {
			t.Error("a context with no deadline is unbounded; everything must fit")
		}
	})

	t.Run("comfortable_budget_fits", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		if !fitsBeforeDeadline(ctx, time.Second) {
			t.Error("1s needed against a 1m budget must fit")
		}
	})

	t.Run("budget_shorter_than_needed_does_not_fit", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if fitsBeforeDeadline(ctx, time.Minute) {
			t.Error("1m needed against a 1s budget must not fit")
		}
	})

	t.Run("expired_budget_does_not_fit", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Nanosecond)
		defer cancel()
		<-ctx.Done()
		if fitsBeforeDeadline(ctx, time.Nanosecond) {
			t.Error("an expired budget holds nothing")
		}
	})
}

// TestEmbeddingRetry_StopsWhenTheBudgetCannotHoldAnotherAttempt is the
// reason the predicate exists. Every caller sits inside a context
// shared with work that follows the embedding — Phase 9's persistence
// budget also pays for the attempt record and the superseded-result
// cleanup, the reflection hop's budget also pays for the ledger writes
// — so an attempt that cannot finish would spend that budget, return
// ctx.Err() anyway, and take the following work down with it. The
// retry gives up instead, leaving the caller the provider's error and
// the time it had left: what it had before this decorator existed.
func TestEmbeddingRetry_StopsWhenTheBudgetCannotHoldAnotherAttempt(t *testing.T) {
	// One attempt takes 300ms against a 450ms budget, so a second
	// (300ms + backoff) cannot fit in the ~150ms left.
	const attemptDuration = 300 * time.Millisecond
	sentinel := errors.New("openai embedding: request failed: i/o timeout")
	inner := &retryFakeEmbedder{
		scripted: []embedScript{{err: sentinel}},
		onCall:   func() { time.Sleep(attemptDuration) },
	}

	ctx, cancel := context.WithTimeout(context.Background(), attemptDuration+150*time.Millisecond)
	defer cancel()

	_, err := fastRetryEmbedder(inner, 3).Embed(ctx, []string{"a"})
	if !errors.Is(err, sentinel) {
		t.Fatalf("want the provider's own error, got %v", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 1 {
		t.Errorf("embedder called %d times, want 1 — the budget could not hold a second attempt", calls)
	}
	if ctx.Err() != nil {
		t.Error("the retry should have given up with budget left, not consumed it")
	}
}

// TestEmbeddingRetry_RetriesWhenTheBudgetIsAmple is the other side of
// the same gate: a generous deadline must not make the retry timid.
func TestEmbeddingRetry_RetriesWhenTheBudgetIsAmple(t *testing.T) {
	inner := &retryFakeEmbedder{scripted: []embedScript{
		{err: errors.New("openai embedding: GOAWAY")},
		{vectors: [][]float64{{1, 2, 3}}},
	}}

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	if _, err := fastRetryEmbedder(inner, 3).Embed(ctx, []string{"a"}); err != nil {
		t.Fatalf("expected success after one retry; got %v", err)
	}
	if calls := atomic.LoadInt64(&inner.calls); calls != 2 {
		t.Errorf("embedder called %d times, want 2", calls)
	}
}

// TestErrorFactsForLog pins what the retry warning is allowed to say
// about a failure: a status when the provider formatted one, the
// error's size, and no text from it at all. A provider quotes the raw
// response body into its error — up to 40 MiB of it — so a line that
// quoted any of that would be carrying whatever the upstream put
// there, credentials included, on paths that previously discarded the
// error entirely.
func TestErrorFactsForLog(t *testing.T) {
	t.Run("nil", func(t *testing.T) {
		if status, size := errorFactsForLog(nil); status != 0 || size != 0 {
			t.Errorf("got (%d, %d), want (0, 0)", status, size)
		}
	})

	t.Run("reads_the_embedding_providers_status_shape", func(t *testing.T) {
		for _, code := range []int{400, 401, 429, 500, 502, 503} {
			err := fmt.Errorf("openai embedding: API error (HTTP %d): upstream said no", code)
			status, size := errorFactsForLog(err)
			if status != code {
				t.Errorf("status = %d, want %d", status, code)
			}
			if size != len(err.Error()) {
				t.Errorf("size = %d, want %d", size, len(err.Error()))
			}
		}
	})

	t.Run("transport_failure_has_no_status", func(t *testing.T) {
		// The motivating failure: the server never answered, so the
		// absence of a status is itself the diagnostic.
		err := errors.New("openai embedding: failed to read response: http2: server sent GOAWAY and closed the connection")
		if status, _ := errorFactsForLog(err); status != 0 {
			t.Errorf("status = %d, want 0 for a transport failure", status)
		}
	})

	t.Run("ignores_a_status_buried_in_the_body", func(t *testing.T) {
		// Only the head is scanned, which is where a provider writes
		// its own prefix. A number the upstream echoed deep in a body
		// is not this error's status.
		err := fmt.Errorf("openai embedding: failed to read response: %s(HTTP 418)", strings.Repeat("x", errorHeadBytesForStatus))
		if status, _ := errorFactsForLog(err); status != 0 {
			t.Errorf("status = %d, want 0 — only the head is scanned", status)
		}
	})

	t.Run("reads_a_typed_status_from_a_wrapped_sdk_error", func(t *testing.T) {
		// The AWS SDK's response error carries HTTPStatusCode(), and
		// the bedrock provider wraps it with %w — so a throttle must
		// report 429 rather than reading as a transport failure.
		err := fmt.Errorf("bedrock embedding: failed on input 3: %w",
			fmt.Errorf("InvokeModel failed: %w", &fakeStatusError{status: 429}))
		if status, _ := errorFactsForLog(err); status != 429 {
			t.Errorf("status = %d, want 429 from the wrapped typed error", status)
		}
	})

	t.Run("reads_the_sdk_text_status_shape", func(t *testing.T) {
		// And when a wrapping has flattened the typed error away, the
		// SDK's own rendering still carries it.
		err := errors.New("bedrock embedding: failed on input 3: operation error BedrockRuntime: InvokeModel, https response error StatusCode: 429, RequestID: abc, ThrottlingException")
		if status, _ := errorFactsForLog(err); status != 429 {
			t.Errorf("status = %d, want 429 from the SDK text shape", status)
		}
	})

	t.Run("bounded_work_on_a_huge_error", func(t *testing.T) {
		// Bounding the scanned input is what bounds the work: this runs
		// synchronously, before the cancellable wait, and a provider
		// will hand over tens of megabytes.
		err := fmt.Errorf("openai embedding: API error (HTTP 502): %s", strings.Repeat("<html>gateway</html>", 2<<20)) // ~42 MB
		start := time.Now()
		status, size := errorFactsForLog(err)
		if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
			t.Errorf("took %v on a 42 MB error — more than the head is being scanned", elapsed)
		}
		if status != 502 {
			t.Errorf("status = %d, want 502", status)
		}
		if size != len(err.Error()) {
			t.Errorf("size = %d, want the error's full length %d", size, len(err.Error()))
		}
	})

	t.Run("returned_error_is_untouched", func(t *testing.T) {
		// The caller still gets the provider's own error in full — the
		// phase that owns the work logs it when the attempts are spent.
		sentinel := fmt.Errorf("openai embedding: API error (HTTP 401): %s", strings.Repeat("x", 4096))
		inner := &retryFakeEmbedder{scripted: []embedScript{{err: sentinel}}}
		_, err := fastRetryEmbedder(inner, 2).Embed(context.Background(), []string{"a"})
		if err == nil || err.Error() != sentinel.Error() {
			t.Error("the error returned to the caller must be the provider's own, in full")
		}
	})
}

// fakeStatusError stands in for the AWS SDK's response error: the only
// thing that matters here is that it exposes HTTPStatusCode(), which
// is how gollm.WrapUpstream reads a status without an SDK import too.
type fakeStatusError struct{ status int }

func (e *fakeStatusError) Error() string       { return "https response error" }
func (e *fakeStatusError) HTTPStatusCode() int { return e.status }
