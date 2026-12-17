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

// Bounded retry around goembedding.Provider.Embed, the counterpart of
// what retry.go does for gollm.Provider.Chat. Every embedding call was
// single-shot, so one dropped connection cost a phase its work (#572).
//
// It classifies nothing: any error is retried except a dead parent
// context. An embedding attempt costs a round-trip where a Chat attempt
// costs a prompt's worth of tokens, so two wasted attempts on a
// permanent failure beat keeping a list of transient signatures for
// seven providers.

// Three attempts rather than the LLM side's two, because an embedding
// attempt is cheap and a whole phase rides on it. Composes with any
// provider-internal retry — worst case outer × inner, the caveat
// retry.go carries for Chat.
const DefaultEmbeddingRetryMaxAttempts = 3

// 2s then 4s before jitter. A dropped connection is resolved by dialling
// a new one, so this rides out a blip rather than draining a queue. Not
// operator-tunable; the attempt budget is the knob.
const DefaultEmbeddingRetryBaseBackoff = 2 * time.Second

// EmbeddingRetryMaxAttemptsEnv mirrors LLM_RETRY_MAX_ATTEMPTS. 1 disables
// retries.
const EmbeddingRetryMaxAttemptsEnv = "EMBEDDING_RETRY_MAX_ATTEMPTS"

type retryingEmbedder struct {
	inner       goembedding.Provider
	maxAttempts int
	baseBackoff time.Duration
}

var _ goembedding.Provider = (*retryingEmbedder)(nil)

// WithEmbeddingRetry wraps provider so its Embed calls retry. Applied at
// the agent's single embedding-provider construction site, which is why
// no call site mentions it.
//
// A nil provider stays a nil interface: "no embedding provider
// configured" is a supported state tested for with `== nil` in a dozen
// places, and a typed nil would pass every one of those checks.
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

// Embed retries a failure up to the attempt budget, returning the last
// error unchanged so each phase's own warning reads as it did before.
//
// A retry re-issues the whole batch, so a provider that splits one
// internally pays again for the sub-requests that succeeded — Embed
// returns no partial result, so nothing here can know which landed
// (#664).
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

		// A dead parent context is reported as itself: a cancellation
		// matters more to the caller than an upstream error that fired
		// on the same tick. Same reasoning as retry.go.
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}

		if attempt >= r.maxAttempts {
			break
		}

		backoff := backoffDuration(r.baseBackoff, attempt)
		fields := r.logFields(attempt, texts, err)

		// Callers share their context with the work that follows the
		// embedding, so an attempt that cannot finish spends that budget
		// and returns ctx.Err() anyway. The previous attempt's duration
		// is an estimate, not a bound — a fast failure then a hang slips
		// through, which only the caller that owns the deadline can
		// prevent (#666).
		if !fitsBeforeDeadline(ctx, spent+backoff) {
			fields["needed_ms"] = (spent + backoff).Milliseconds()
			logger.WithFields(fields).Warn("Embedding call failed; not enough budget left for another attempt")
			break
		}

		fields["backoff_ms"] = backoff.Milliseconds()
		logger.WithFields(fields).Warn("Embedding call failed; retrying")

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

// logFields describes a failed attempt without quoting the error.
// Providers put the raw response body in theirs — openai reads up to
// 40 MiB of it — so the warning carries facts instead; masking an
// arbitrary upstream body is pattern work with no end (#665). The error
// still reaches the caller in full, and the phase logs it there.
func (r *retryingEmbedder) logFields(attempt int, texts []string, err error) logger.Fields {
	status, size := errorFactsForLog(err)
	return logger.Fields{
		"attempt":     attempt,
		"max":         r.maxAttempts,
		"texts":       len(texts),
		"http_status": status,
		"error_bytes": size,
	}
}

func fitsBeforeDeadline(ctx context.Context, need time.Duration) bool {
	deadline, ok := ctx.Deadline()
	if !ok {
		return true
	}
	return time.Until(deadline) > need
}

// The embedding providers format a status as "(HTTP 502)". Deliberately
// not merged into extractHTTPStatus, which reads the LLM providers'
// shapes and feeds their retry classifier.
var embeddingHTTPStatusRegex = regexp.MustCompile(`\(HTTP (\d{3})\)`)

// errorHeadBytesForStatus bounds the scan: a provider writes its prefix
// first and appends any body after it.
const errorHeadBytesForStatus = 512

// errorFactsForLog reports the status the provider gave and the error's
// size. Status 0 means it gave none, which says the connection failed
// before the server answered.
//
// The typed interface comes first because the AWS SDK's status survives
// wrapping there and not in the text, so a Bedrock throttle reports 429
// instead of looking like a transport failure.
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
	for _, re := range []*regexp.Regexp{embeddingHTTPStatusRegex, sdkStatusRegex} {
		if m := re.FindStringSubmatch(head); len(m) == 2 {
			status, _ = strconv.Atoi(m[1])
			return status, size
		}
	}
	return 0, size
}

func (r *retryingEmbedder) Dimensions() int   { return r.inner.Dimensions() }
func (r *retryingEmbedder) ModelName() string { return r.inner.ModelName() }

// Validate is a liveness check whose answer a caller wants promptly, so
// it is not retried. The pre-flight and connection-test paths issue a
// real Embed instead, so they are covered by the retry above.
func (r *retryingEmbedder) Validate(ctx context.Context) error { return r.inner.Validate(ctx) }
