package ai

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

// A model can decline a step (stop_reason "refusal"): Claude Opus 5.5's
// classifiers do so at random on requests they misread. One declined step
// must not fail a run that has already done its work.

func reply(content string) *gollm.ChatResponse {
	return &gollm.ChatResponse{Content: content, Model: "mock-model", StopReason: "end_turn", Usage: gollm.Usage{InputTokens: 10, OutputTokens: 10}}
}

func refusal() *gollm.ChatResponse {
	return &gollm.ChatResponse{Model: "mock-model", StopReason: gollm.StopReasonRefusal, Usage: gollm.Usage{InputTokens: 10}}
}

func exploreScripted(t *testing.T, queue ...*gollm.ChatResponse) (*ExplorationResult, *testutil.MockLLMProvider, error) {
	t.Helper()
	engine, provider := buildTestEngine(t, ExplorationEngineOptions{MaxSteps: 10}, nil)
	provider.ResponseQueue = queue
	result, err := engine.Explore(context.Background(), ExplorationContext{
		ProjectID:     "proj-1",
		Dataset:       "test_dataset",
		InitialPrompt: "Explore the data.",
	})
	return result, provider, err
}

// A declined step is asked again under the same number, with the same
// conversation, and the run carries on; the count of declines in a row
// starts over once a step goes through.
func TestExplore_DeclinedStepIsAskedAgain(t *testing.T) {
	result, provider, err := exploreScripted(t,
		reply(`{"purpose": "count", "query": "SELECT 1 FROM test_dataset.users"}`),
		refusal(),
		refusal(),
		reply(`{"purpose": "split", "query": "SELECT 2 FROM test_dataset.users"}`),
		refusal(),
		refusal(),
		reply(`{"done": true, "summary": "covered"}`),
	)
	if err != nil {
		t.Fatalf("Explore: %v", err)
	}
	if !result.Completed {
		t.Errorf("completed = false, msg %q", result.CompletionMsg)
	}
	var numbers []int
	for _, s := range result.Steps {
		numbers = append(numbers, s.Step)
	}
	if !reflect.DeepEqual(numbers, []int{1, 2, 3}) {
		t.Errorf("step numbers = %v, want [1 2 3] (a declined step must not use up a number)", numbers)
	}
	if len(provider.Calls) != 7 {
		t.Fatalf("calls = %d, want 7", len(provider.Calls))
	}
	// Calls 1-3 are step 2: the declined calls added nothing, so the request
	// asked again is the one that was declined.
	for _, i := range []int{2, 3} {
		if !reflect.DeepEqual(provider.Calls[i].Request.Messages, provider.Calls[1].Request.Messages) {
			t.Errorf("call %d differs from the declined call 1: the declined turn changed the conversation", i)
		}
	}
}

// Declined several times in a row after real work: exploration ends with the
// steps it has, and the run goes on instead of failing.
func TestExplore_DeclinesInARowEndExplorationWithTheStepsTaken(t *testing.T) {
	result, provider, err := exploreScripted(t,
		reply(`{"purpose": "count", "query": "SELECT 1 FROM test_dataset.users"}`),
		refusal(),
		refusal(),
		refusal(),
		reply(`{"purpose": "never reached", "query": "SELECT 2 FROM test_dataset.users"}`),
	)
	if err != nil {
		t.Fatalf("Explore: %v (a run with steps behind it must not fail)", err)
	}
	if result.Completed {
		t.Error("completed = true, want false: the model never signalled done")
	}
	if len(result.Steps) != 1 || result.TotalSteps != 1 {
		t.Errorf("steps = %d, total = %d, want the 1 step taken", len(result.Steps), result.TotalSteps)
	}
	if !strings.Contains(result.CompletionMsg, "declined 3 steps in a row") {
		t.Errorf("completion msg = %q", result.CompletionMsg)
	}
	if got := 1 + maxConsecutiveRefusals; len(provider.Calls) != got {
		t.Errorf("calls = %d, want %d", len(provider.Calls), got)
	}
}

// With no step taken there is nothing to analyse, so the run fails, and the
// error still says the model refused.
func TestExplore_DeclinesBeforeAnyStepFailTheRun(t *testing.T) {
	_, provider, err := exploreScripted(t, refusal(), refusal(), refusal(), reply(`{"done": true, "summary": "x"}`))
	if !errors.Is(err, ErrModelRefused) {
		t.Fatalf("err = %v, want ErrModelRefused", err)
	}
	if len(provider.Calls) != maxConsecutiveRefusals {
		t.Errorf("calls = %d, want %d", len(provider.Calls), maxConsecutiveRefusals)
	}
}
