package ai

import (
	"context"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/queryexec"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

// The layer's "thinking off" setting has to reach every request as the off
// sentinel, and win over reasoning — which live detection can switch on for a
// model the user explicitly told not to think.
func TestSetThinkingOff(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	client, _ := New(provider, "qwen3.8-27b")

	client.SetReasoning(true)
	client.SetThinkingOff(true)
	if !client.ThinkingOff() {
		t.Fatal("ThinkingOff() = false after SetThinkingOff(true)")
	}
	if _, err := client.Chat(context.Background(), "p", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got := provider.Calls[0].Request.ReasoningEffort; got != gollm.ReasoningEffortOff {
		t.Errorf("thinking off: ReasoningEffort = %q, want %q", got, gollm.ReasoningEffortOff)
	}

	// Back to the model default: reasoning applies again.
	client.SetThinkingOff(false)
	if _, err := client.Chat(context.Background(), "p", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got := provider.Calls[1].Request.ReasoningEffort; got != gollm.DefaultReasoningEffort {
		t.Errorf("thinking back on: ReasoningEffort = %q, want %q", got, gollm.DefaultReasoningEffort)
	}
}

// A call made under WithMinimalThinking asks for off; the client's own
// setting is untouched for every other call.
func TestWithMinimalThinking(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	client, _ := New(provider, "qwen3.8-27b")
	client.SetReasoning(true)

	if _, err := client.Chat(WithMinimalThinking(context.Background()), "p", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if _, err := client.Chat(context.Background(), "p", "", 100); err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if got := provider.Calls[0].Request.ReasoningEffort; got != gollm.ReasoningEffortOff {
		t.Errorf("marked call: ReasoningEffort = %q, want %q", got, gollm.ReasoningEffortOff)
	}
	if got := provider.Calls[1].Request.ReasoningEffort; got != gollm.DefaultReasoningEffort {
		t.Errorf("unmarked call: ReasoningEffort = %q, want %q", got, gollm.DefaultReasoningEffort)
	}
}

// A SQL fix is a small mechanical job: it asks the model not to think, which
// on Qwen 3.8 27B is seconds instead of minutes per fix.
func TestSQLFixer_AsksForMinimalThinking(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content:    "```sql\nSELECT region FROM customers\n```",
		StopReason: "end_turn",
	}
	client, _ := New(provider, "qwen3.8-27b")
	client.SetReasoning(true)
	fixer := NewSQLFixer(SQLFixerOptions{Client: client, SQLFixPrompt: "Fix {{ORIGINAL_SQL}}: {{ERROR_MESSAGE}}", Dataset: "d"})

	if _, err := fixer.FixSQL(context.Background(), "SELECT region_name FROM customers", "column region_name does not exist", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	if got := provider.Calls[0].Request.ReasoningEffort; got != gollm.ReasoningEffortOff {
		t.Errorf("SQL fix ReasoningEffort = %q, want %q", got, gollm.ReasoningEffortOff)
	}
}
