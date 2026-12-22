package agentserver

import (
	"context"
	"errors"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// fakeFailureRecorder records the two writes recordRunFailure can make, in
// order, so a test can assert on the sequence rather than only on the calls.
type fakeFailureRecorder struct {
	failCalls      []failCall
	lifecycleCalls []models.RunLifecycleEvent
	failLanded     bool
	failErr        error
	lifecycleErr   error
}

type failCall struct {
	runID       string
	discoveryID string
	errMsg      string
	attempt     int
}

func (f *fakeFailureRecorder) Fail(_ context.Context, runID, discoveryID, errMsg string, attempt int) (bool, error) {
	f.failCalls = append(f.failCalls, failCall{runID, discoveryID, errMsg, attempt})
	return f.failLanded, f.failErr
}

func (f *fakeFailureRecorder) AppendLifecycle(_ context.Context, _ string, ev models.RunLifecycleEvent, _ int) error {
	f.lifecycleCalls = append(f.lifecycleCalls, ev)
	return f.lifecycleErr
}

// TestRecordRunFailure_WritesTheAgentsOwnReason is the defect this exists for:
// an error raised before the compute phase produced a result never reached
// finalizeStatus, so the agent wrote nothing at all and the only account of
// the failure was whatever a runner's watcher could infer from outside the
// process — on Kubernetes the container's terminated reason, which is the
// literal string "Error", and on a deployment with no container-log
// collection nothing at all.
func TestRecordRunFailure_WritesTheAgentsOwnReason(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true}
	cause := errors.New("schema cache is empty for project p-1")

	recordRunFailure(context.Background(), rec, "run-1", 1, cause)

	if len(rec.failCalls) != 1 {
		t.Fatalf("Fail called %d times, want once", len(rec.failCalls))
	}
	got := rec.failCalls[0]
	if got.errMsg != cause.Error() {
		t.Errorf("error = %q, want the agent's own message", got.errMsg)
	}
	if got.runID != "run-1" || got.attempt != 1 {
		t.Errorf("Fail(%q, attempt %d), want run-1 attempt 1", got.runID, got.attempt)
	}
	// Empty: this path runs before any partial result exists, so there is no
	// discovery to back-reference.
	if got.discoveryID != "" {
		t.Errorf("discovery_id = %q, want empty — nothing was persisted", got.discoveryID)
	}
}

// TestRecordRunFailure_AppendsTheLifecycleEventItRecorded covers the record
// that outlives a resume. BeginResume clears `error` and `completed_at` on the
// run document, on the stated grounds that the lifecycle log keeps the
// failure — and the watcher's FailAttempt, which used to push that event, is
// status-fenced, so it no longer fires once this write lands first.
func TestRecordRunFailure_AppendsTheLifecycleEventItRecorded(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true}

	recordRunFailure(context.Background(), rec, "run-1", 3, errors.New("warehouse health check failed"))

	if len(rec.lifecycleCalls) != 1 {
		t.Fatalf("AppendLifecycle called %d times, want once", len(rec.lifecycleCalls))
	}
	ev := rec.lifecycleCalls[0]
	if ev.Status != models.RunStatusFailed {
		t.Errorf("lifecycle status = %q, want failed", ev.Status)
	}
	if ev.Reason != "warehouse health check failed" {
		t.Errorf("lifecycle reason = %q, want the failure's own message", ev.Reason)
	}
	if ev.Attempt != 3 {
		t.Errorf("lifecycle attempt = %d, want 3", ev.Attempt)
	}
	if ev.At.IsZero() {
		t.Error("lifecycle event has no timestamp")
	}
}

// TestRecordRunFailure_SilentWhenTheStatusWriteDidNotLand is the ordering
// rule. Fail is status-fenced to pending/running, so a no-op means something
// had already reached a terminal status — the orchestrator's own
// finalizeStatus with its own message, a cancel, a pause — or the run belongs
// to another attempt now. Appending an outcome event on top of any of those
// would have the lifecycle log contradict the status beside it.
func TestRecordRunFailure_SilentWhenTheStatusWriteDidNotLand(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: false}

	recordRunFailure(context.Background(), rec, "run-1", 2, errors.New("discovery cancelled: context canceled"))

	if len(rec.failCalls) != 1 {
		t.Fatalf("Fail called %d times, want once", len(rec.failCalls))
	}
	if len(rec.lifecycleCalls) != 0 {
		t.Errorf("appended %d lifecycle events after a no-op status write, want none", len(rec.lifecycleCalls))
	}
}

// TestRecordRunFailure_SilentWhenTheStatusWriteErrored: an error is not the
// same answer as a no-op. It establishes nothing about who owns the run, so it
// licenses nothing — least of all an outcome event.
func TestRecordRunFailure_SilentWhenTheStatusWriteErrored(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true, failErr: errors.New("mongo is unreachable")}

	recordRunFailure(context.Background(), rec, "run-1", 1, errors.New("boom"))

	if len(rec.lifecycleCalls) != 0 {
		t.Errorf("appended %d lifecycle events after a failed status write, want none", len(rec.lifecycleCalls))
	}
}

// TestRecordRunFailure_LifecycleFailureIsNotFatal: the process is already on
// its way out with the error. Losing the event costs the resume its record of
// why; it must not cost the exit.
func TestRecordRunFailure_LifecycleFailureIsNotFatal(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true, lifecycleErr: errors.New("mongo is unreachable")}
	recordRunFailure(context.Background(), rec, "run-1", 1, errors.New("boom"))
	if len(rec.failCalls) != 1 {
		t.Fatalf("Fail called %d times, want once", len(rec.failCalls))
	}
}

// TestRecordRunFailure_NoRunToWriteTo: the agent also runs with no run id at
// all (`--test-mode`, a bare CLI invocation). There is no document to record
// anything on, and Fail would reject the empty id anyway.
func TestRecordRunFailure_NoRunToWriteTo(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true}
	recordRunFailure(context.Background(), rec, "", 1, errors.New("boom"))
	if len(rec.failCalls) != 0 || len(rec.lifecycleCalls) != 0 {
		t.Errorf("wrote to a run that does not exist: %d status, %d lifecycle", len(rec.failCalls), len(rec.lifecycleCalls))
	}
}

// TestRecordRunFailure_AttemptComesFromTheResumeState pins the fence the call
// site passes. The attempt is what every write against the run document is
// filtered on: a run that is not a resume is attempt 1, and a resumed one is
// whatever BeginResume stamped — never a derived number.
func TestRecordRunFailure_AttemptComesFromTheResumeState(t *testing.T) {
	cases := []struct {
		name  string
		state *discovery.ResumeState
		want  int
	}{
		{"not a resume", nil, 1},
		{"resumed", &discovery.ResumeState{Attempt: 4}, 4},
		{"resume state with no attempt", &discovery.ResumeState{}, 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := &fakeFailureRecorder{failLanded: true}
			recordRunFailure(context.Background(), rec, "run-1", tc.state.AttemptNumber(), errors.New("boom"))
			if got := rec.failCalls[0].attempt; got != tc.want {
				t.Errorf("attempt = %d, want %d", got, tc.want)
			}
			if got := rec.lifecycleCalls[0].Attempt; got != tc.want {
				t.Errorf("lifecycle attempt = %d, want %d", got, tc.want)
			}
		})
	}
}
