package agentserver

import (
	"context"
	"errors"
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// fakeFailureRecorder records what recordRunFailure wrote.
type fakeFailureRecorder struct {
	failCalls  []failCall
	failLanded bool
	failErr    error
}

type failCall struct {
	runID       string
	discoveryID string
	errMsg      string
	attempt     int
	event       models.RunLifecycleEvent
}

func (f *fakeFailureRecorder) FailWithLifecycle(_ context.Context, runID, discoveryID, errMsg string, attempt int, ev models.RunLifecycleEvent) (bool, error) {
	f.failCalls = append(f.failCalls, failCall{runID, discoveryID, errMsg, attempt, ev})
	return f.failLanded, f.failErr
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

// TestRecordRunFailure_CarriesTheLifecycleEventInTheSameWrite covers the
// record that outlives a resume. BeginResume clears `error` and `completed_at`
// on the run document, on the stated grounds that the lifecycle log keeps the
// failure — and the watcher's FailAttempt, which used to push that event, is
// status-fenced, so it no longer fires once this write lands first.
//
// In the SAME write, because two writes are two writes a resume can land
// between: the status alone makes the run resumable, and the attempt-fenced
// event that was meant to follow would then match nothing.
func TestRecordRunFailure_CarriesTheLifecycleEventInTheSameWrite(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true}

	recordRunFailure(context.Background(), rec, "run-1", 3, errors.New("warehouse health check failed"))

	if len(rec.failCalls) != 1 {
		t.Fatalf("wrote %d times, want exactly one", len(rec.failCalls))
	}
	ev := rec.failCalls[0].event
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

// TestRecordRunFailure_ANoOpIsNotAnError: the write is status-fenced, so a
// no-op means something had already reached a terminal status — the
// orchestrator's own finalizeStatus with its own message, a cancel, a pause —
// or the run belongs to another attempt now. All of those are answers to leave
// alone, and the process still exits with its error either way.
func TestRecordRunFailure_ANoOpIsNotAnError(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: false}
	recordRunFailure(context.Background(), rec, "run-1", 2, errors.New("discovery cancelled: context canceled"))
	if len(rec.failCalls) != 1 {
		t.Fatalf("wrote %d times, want exactly one attempt", len(rec.failCalls))
	}
}

// TestRecordRunFailure_WriteFailureIsNotFatal: the process is already on its
// way out with the error. Losing the record costs the operator the reason; it
// must not cost the exit.
func TestRecordRunFailure_WriteFailureIsNotFatal(t *testing.T) {
	rec := &fakeFailureRecorder{failErr: errors.New("mongo is unreachable")}
	recordRunFailure(context.Background(), rec, "run-1", 1, errors.New("boom"))
	if len(rec.failCalls) != 1 {
		t.Fatalf("wrote %d times, want exactly one attempt", len(rec.failCalls))
	}
}

// TestRecordRunFailure_NoRunToWriteTo: the agent also runs with no run id at
// all (`--test-mode`, a bare CLI invocation). There is no document to record
// anything on, and the write would reject the empty id anyway.
func TestRecordRunFailure_NoRunToWriteTo(t *testing.T) {
	rec := &fakeFailureRecorder{failLanded: true}
	recordRunFailure(context.Background(), rec, "", 1, errors.New("boom"))
	if len(rec.failCalls) != 0 {
		t.Errorf("wrote to a run that does not exist: %d writes", len(rec.failCalls))
	}
}

// TestRecordRunFailure_RepositorySatisfiesTheSeam keeps the interface and the
// concrete repository from drifting apart in a way only the production call
// site would catch.
func TestRecordRunFailure_RepositorySatisfiesTheSeam(t *testing.T) {
	var _ runFailureRecorder = (*database.RunRepository)(nil)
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
			if got := rec.failCalls[0].event.Attempt; got != tc.want {
				t.Errorf("lifecycle attempt = %d, want %d", got, tc.want)
			}
		})
	}
}
