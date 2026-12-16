package ai

import (
	"context"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/decisionbox-io/decisionbox/libs/go-common/config"
	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	logger "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

// Embedding retry on transient upstream failures.
//
// Why this exists: every embedding call the agent makes was
// single-shot, so one dropped connection cost a whole phase its
// work. Observed in production as
//
//	openai embedding: failed to read response: http2: server sent
//	GOAWAY and closed the connection
//
// which left one analysis area's 56 findings unclustered — 0
// clusters in 0.7s where the neighbouring areas produced 2-7 each —
// and let a restatement the consolidation pass would have folded
// reach validation and ship as a visible duplicate. The same
// single-shot shape sits under the run's whole vector index, the
// schema index, each step's index and the cached-schema queries,
// where a dropped connection costs correspondingly more.
//
// What it does: wraps goembedding.Provider.Embed in a bounded
// exponential backoff with jitter, mirroring what retry.go does
// for gollm.Provider.Chat. Dimensions / ModelName / Validate pass
// straight through.
//
// What it deliberately does NOT do: classify the error. A
// permanent failure costs a couple of extra attempts and ends at
// the same warning the phase logs today, which is cheaper than
// maintaining a list of transient signatures for seven embedding
// providers — unlike the LLM side, where an attempt costs real
// token budget and the classifier earns its keep. The one
// exception is a cancelled or expired parent context: retrying
// there would defeat the signal the caller just sent.

// DefaultEmbeddingRetryMaxAttempts caps the total number of Embed
// calls per logical call (initial + retries). Three, rather than
// the LLM side's two, because an embedding attempt costs a
// round-trip and fractions of a cent where a Chat attempt costs a
// prompt's worth of tokens, and because what rides on it is a
// whole phase: the index the run is searchable by, or an area's
// consolidation.
//
// IMPORTANT: this composes with any provider-internal retry, the
// same caveat retry.go carries for Chat — worst-case total
// attempts = outer × inner. Operators who care about the blast
// radius should lower this knob.
//
// The budget is a ceiling, not a promise: a caller whose context
// cannot hold another attempt gets fewer (see Embed).
const DefaultEmbeddingRetryMaxAttempts = 3

// DefaultEmbeddingRetryBaseBackoff is the first retry's delay,
// doubling thereafter (2s → 4s before jitter). Short on purpose:
// the motivating failure is a dropped connection, which the next
// attempt resolves by dialling a new one, so the wait is there to
// ride out a brief upstream blip rather than to drain a queue.
//
// The backoff is NOT the added latency. A retried attempt also
// re-runs the call, whose duration is bounded per HTTP request by
// the provider's own client timeout (60s for most, 120s for
// Ollama) — so against a hanging endpoint the default budget
// costs ~6s of backoff plus two more executions, and what
// actually caps it is the caller's context: 30s for the
// index-schema pre-flight and the dashboard's connection test,
// DISCOVERY_MAX_DURATION for a run.
//
// Not operator-tunable: with the attempt budget bounded there is
// no deployment this number is wrong for, and an unused knob is a
// knob to keep documented and tested. backoffDuration clamps the
// growth at MaxBackoff, so a widened attempt budget stays sane.
const DefaultEmbeddingRetryBaseBackoff = 2 * time.Second

// EmbeddingRetryMaxAttemptsEnv is the env var operators flip to
// widen or shrink the retry budget, mirroring
// LLM_RETRY_MAX_ATTEMPTS. Set to 1 to disable retries entirely
// (initial attempt only).
const EmbeddingRetryMaxAttemptsEnv = "EMBEDDING_RETRY_MAX_ATTEMPTS"

// maxLoggedErrorBytes bounds the provider error quoted in the retry
// warning. Not housekeeping: several embedding providers put the raw
// response body in the error (openai/provider.go reads up to 40 MiB
// before quoting it), which a gateway returning an HTML page makes
// large and a transient 5xx makes likely — and the subprocess runner
// reads agent stderr with a bufio.Scanner capped at 512 KiB per line,
// so one oversized log line stops the pump, fills the pipe and blocks
// the next write the agent makes, past any context. 2 KiB keeps a
// real diagnostic and the line far below that cap. The error RETURNED
// to the caller is never touched.
//
// The providers themselves are left alone: six of them quote an
// unbounded, unredacted body into the error, and the phase warnings
// that already log it in full predate this retry — issue #665, not
// this change.
const maxLoggedErrorBytes = 2048

// retryingEmbedder decorates a goembedding.Provider with the
// retry above. Everything but Embed delegates untouched.
type retryingEmbedder struct {
	inner       goembedding.Provider
	maxAttempts int
	baseBackoff time.Duration
}

// Compile-time check: the decorator is substitutable for the
// provider it wraps, so no consumer has to know it is there.
var _ goembedding.Provider = (*retryingEmbedder)(nil)

// WithEmbeddingRetry wraps provider so its Embed calls retry on
// transient failures. Applied once at the agent's single
// embedding-provider construction site, which is why none of the
// call sites mention it.
//
// A nil provider is returned as a nil interface, NOT as a
// decorator around nothing: "no embedding provider configured" is
// a supported state the agent checks for with `== nil` in a dozen
// places, and a typed nil inside an interface would pass every
// one of those checks and panic on first use.
func WithEmbeddingRetry(provider goembedding.Provider) goembedding.Provider {
	if provider == nil {
		return nil
	}
	maxAttempts := config.GetEnvAsInt(EmbeddingRetryMaxAttemptsEnv, DefaultEmbeddingRetryMaxAttempts)
	if maxAttempts < 1 {
		maxAttempts = 1
	}
	return &retryingEmbedder{
		inner:       provider,
		maxAttempts: maxAttempts,
		baseBackoff: DefaultEmbeddingRetryBaseBackoff,
	}
}

// Embed calls the wrapped provider, retrying a failure up to the
// attempt budget with exponential backoff and jitter.
//
// The error from the final attempt is returned unchanged, not
// wrapped: every phase already logs a warning naming what the
// failure cost it, and those warnings quote the provider error —
// an "exhausted N attempts" prefix would only push the useful part
// of the message further from the start of the line.
//
// A retry re-issues the WHOLE batch. Providers that split one
// internally — openai chunks at 96 inputs, bedrock issues one
// request per input — therefore pay again for the sub-requests
// that already succeeded, bounded by the attempt budget. Nothing
// at this boundary can do better: Embed returns no partial result,
// so the decorator cannot know which inputs landed, and it has no
// safe chunk size of its own. Retrying inside each provider's own
// request loop is the fix and is tracked in issue #664; until then
// the trade-off is paying for part of a large batch twice against
// losing the whole index, and EMBEDDING_RETRY_MAX_ATTEMPTS=1 is
// the way out for a deployment that prefers the latter.
func (r *retryingEmbedder) Embed(ctx context.Context, texts []string) ([][]float64, error) {
	var lastErr error
	for attempt := 1; ; attempt++ {
		started := time.Now()
		vectors, err := r.inner.Embed(ctx, texts)
		if err == nil {
			return vectors, nil
		}
		lastErr = err
		spent := time.Since(started)

		// A dead parent context ends the loop whichever flavour it
		// is — Canceled (the operator or the run gave up) or
		// DeadlineExceeded (the run's own cap fired). ctx.Err() is
		// surfaced in place of the provider error for the reason
		// retry.go surfaces it for Chat: the cancellation is what
		// the caller needs to know about, and an upstream error
		// that happened to fire on the same tick would read as an
		// embedding failure.
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}

		if attempt >= r.maxAttempts {
			break
		}

		backoff := backoffDuration(r.baseBackoff, attempt)

		// Don't start an attempt the budget cannot hold. Every caller
		// here is inside a context shared with work that follows the
		// embedding — Phase 9's persistence budget also pays for the
		// attempt record and the superseded-result cleanup, and the
		// reflection hop's DISCOVERY_REFLECTION_TIMEOUT also pays for
		// the ledger writes. An attempt that cannot finish spends that
		// budget and returns ctx.Err() anyway, so starting it trades
		// the work after it for nothing. Giving up here instead leaves
		// the caller with the provider's error and whatever time it had
		// left, which is what it would have had before this retry
		// existed. The previous attempt's duration is the estimate for
		// the next one; a context with no deadline is not bounded at
		// all and always retries.
		if !fitsBeforeDeadline(ctx, spent+backoff) {
			logger.WithFields(logger.Fields{
				"attempt":   attempt,
				"max":       r.maxAttempts,
				"needed_ms": (spent + backoff).Milliseconds(),
				"texts":     len(texts),
				"error":     boundedErrorForLog(err),
			}).Warn("Embedding call failed; not enough budget left for another attempt")
			break
		}

		logger.WithFields(logger.Fields{
			"attempt":    attempt,
			"max":        r.maxAttempts,
			"backoff_ms": backoff.Milliseconds(),
			"texts":      len(texts),
			"error":      boundedErrorForLog(err),
		}).Warn("Embedding call failed; retrying")

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return nil, ctx.Err()
		case <-timer.C:
		}
	}

	return nil, lastErr
}

// fitsBeforeDeadline reports whether need still fits before ctx's
// deadline. A context without one (context.Background, or a run with
// DISCOVERY_MAX_DURATION disabled) is unbounded, so everything fits.
func fitsBeforeDeadline(ctx context.Context, need time.Duration) bool {
	deadline, ok := ctx.Deadline()
	if !ok {
		return true
	}
	return time.Until(deadline) > need
}

// boundedErrorForLog renders err for a log field: clipped to
// maxLoggedErrorBytes at a rune boundary, then masked for credentials
// through the shared gollm.SanitizeErrorBody. The count of dropped
// bytes is kept, because "the body was enormous" is itself the
// diagnostic when a gateway answers with a page instead of JSON.
//
// Clipping comes FIRST so the work is bounded too, not just the
// output. The sanitizer copies its input and runs a regex over all of
// it; against the 40 MiB an embedding provider will quote that is tens
// of millions of bytes of allocation and seconds of CPU, spent
// synchronously before the cancellable wait, on a log line nobody may
// even have enabled.
//
// Clipping first is safe for exactly this pattern family, which is why
// the order can be chosen on cost. Every credential it matches is
// introduced by a marker that precedes it ("sk-", "Bearer ",
// `"api-key":`), and the clip keeps a PREFIX — so a key inside the
// kept text keeps its marker, and a key straddling the cut keeps its
// marker plus a head the pattern still matches, since each alternative
// matches one or more value characters rather than a whole token. What
// the cut can remove is value characters, never the marker that makes
// them recognisable. Pinned by TestBoundedErrorForLog.
//
// The error returned to the caller is untouched, so each phase's own
// warning still carries the provider's text as it does today.
func boundedErrorForLog(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if len(msg) <= maxLoggedErrorBytes {
		return gollm.SanitizeErrorBody([]byte(msg), 0)
	}
	cut := maxLoggedErrorBytes
	for cut > 0 && !utf8.RuneStart(msg[cut]) {
		cut--
	}
	// maxLen 0: the clip above already bounded it, and a second cut
	// inside the sanitizer would not respect the rune boundary.
	return fmt.Sprintf("%s… (%d bytes truncated)",
		gollm.SanitizeErrorBody([]byte(msg[:cut]), 0), len(msg)-cut)
}

// Dimensions passes through — it reports the model's vector width
// from local configuration and makes no call.
func (r *retryingEmbedder) Dimensions() int { return r.inner.Dimensions() }

// ModelName passes through — local configuration, no call.
func (r *retryingEmbedder) ModelName() string { return r.inner.ModelName() }

// Validate passes through deliberately: it answers "are these
// credentials and this model usable", which a caller wants
// answered promptly rather than after a retry chain. Note that
// the agent's two liveness checks — the index-schema pre-flight
// and the dashboard's embedding connection test — do not call it
// at all; both issue a real one-text Embed, so both are covered
// by the retry above and bounded by their own 30s context.
func (r *retryingEmbedder) Validate(ctx context.Context) error { return r.inner.Validate(ctx) }
