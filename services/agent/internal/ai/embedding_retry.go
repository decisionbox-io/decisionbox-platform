package ai

import (
	"context"
	"errors"
	"regexp"
	"strconv"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/config"
	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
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
		// existed. A context with no deadline is not bounded at all
		// and always retries.
		//
		// The previous attempt's duration is an estimate, not a bound:
		// a failure that returns instantly and a retry that then hangs
		// slip through it. Nothing here can bound that, because the
		// FIRST attempt takes the caller's whole context too — which is
		// the shape of the problem and why bounding a best-effort
		// embedding against a shared deadline belongs with the caller
		// that owns the deadline. Issue #666.
		if !fitsBeforeDeadline(ctx, spent+backoff) {
			status, size := errorFactsForLog(err)
			logger.WithFields(logger.Fields{
				"attempt":     attempt,
				"max":         r.maxAttempts,
				"needed_ms":   (spent + backoff).Milliseconds(),
				"texts":       len(texts),
				"http_status": status,
				"error_bytes": size,
			}).Warn("Embedding call failed; not enough budget left for another attempt")
			break
		}

		status, size := errorFactsForLog(err)
		logger.WithFields(logger.Fields{
			"attempt":     attempt,
			"max":         r.maxAttempts,
			"backoff_ms":  backoff.Milliseconds(),
			"texts":       len(texts),
			"http_status": status,
			"error_bytes": size,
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

// The retry warning deliberately carries NO text from the error, only
// facts about it: the HTTP status, when the provider formatted one,
// and the error's size.
//
// That is a decision about what this layer can promise rather than a
// style choice. Several embedding providers quote the raw response
// body into the error — openai/provider.go reads up to 40 MiB under an
// io.LimitReader before formatting it — and a gateway answering a
// transient 5xx with a page, or echoing the request it rejected, puts
// upstream-controlled bytes in that body. Masking them is pattern
// work, and pattern work over an arbitrary body has no end: a review
// of this file walked an echoed credential through a header line, a
// JSON string, a marshalled header array, a multi-valued array and a
// base64 alphabet, and the next encoding is always available. Logging
// no body closes the question instead of narrowing it.
//
// Nothing is lost where it matters. The error is returned to the
// caller untouched, so the phase that owns the work still logs it in
// full when the attempts are spent — which is the case that costs a
// phase its work and the one #572 is about. What this line drops is a
// reason string for a transient that was absorbed, on paths that
// either log the same error anyway or, like ask-serve's router
// (askserve/router.go:61), discard it entirely.
//
// Two integers answer most of what an operator asks of a retry line.
// A status says the server answered and how; its absence says the
// connection failed before it did, which is the shape of the GOAWAY
// that motivated all this.

// embeddingHTTPStatusRegex matches the status as the embedding
// providers format it — "(HTTP 502)" — which is their own shape,
// different from the "status NNN" / "(NNN)" the LLM providers use and
// that extractHTTPStatus reads. Kept separate rather than widening
// that one: it feeds the LLM retry's classifier, where matching a new
// shape would change which Chat errors retry.
var embeddingHTTPStatusRegex = regexp.MustCompile(`\(HTTP (\d{3})\)`)

// errorFactsForLog returns what can be said about err without quoting
// any of it: the HTTP status the provider reported (0 when it reported
// none, which is itself the signal that the connection failed rather
// than the server answering) and the error's size in bytes.
//
// The status is looked for three ways, because the providers do not
// agree on one:
//
//   - the typed interface first. The AWS SDK's response error carries
//     HTTPStatusCode() int, so a Bedrock throttle arrives with its 429
//     and no SDK import is needed — the same assertion, for the same
//     reason, as gollm.WrapUpstream.
//   - then "(HTTP NNN)", the HTTP providers' own shape.
//   - then "StatusCode: NNN", which is how the AWS SDK renders it in
//     text, for a wrapping that lost the typed error.
//
// Without the first two of those, every Bedrock failure logged status
// 0 and read as a transport failure, which is precisely the
// distinction this field exists to make.
//
// The text forms are read from the head of the message only. A
// provider writes its own prefix first and appends any body after it,
// so the status is always within the first few hundred bytes — and
// bounding the input bounds the work, which matters when the body can
// be 40 MiB and this runs before the cancellable wait.
func errorFactsForLog(err error) (status, size int) {
	if err == nil {
		return 0, 0
	}
	size = len(err.Error())

	var withStatus interface{ HTTPStatusCode() int }
	if errors.As(err, &withStatus) {
		if s := withStatus.HTTPStatusCode(); s > 0 {
			return s, size
		}
	}

	head := err.Error()
	if len(head) > errorHeadBytesForStatus {
		head = head[:errorHeadBytesForStatus]
	}
	if m := embeddingHTTPStatusRegex.FindStringSubmatch(head); len(m) == 2 {
		status, _ = strconv.Atoi(m[1])
		return status, size
	}
	if m := sdkStatusRegex.FindStringSubmatch(head); len(m) == 2 {
		status, _ = strconv.Atoi(m[1])
	}
	return status, size
}

// errorHeadBytesForStatus bounds how much of an error is scanned for a
// status code. Generous next to any provider prefix, trivial next to
// the body one of them can carry.
const errorHeadBytesForStatus = 512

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
