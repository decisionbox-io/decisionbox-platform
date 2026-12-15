package ollama

import (
	"context"
	"errors"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestChat_RejectsToolsWithSentinel(t *testing.T) {
	p := &OllamaProvider{model: "any"}
	_, err := p.Chat(context.Background(), gollm.ChatRequest{
		Tools: []gollm.ToolDefinition{{Name: "x"}},
	})
	if err == nil {
		t.Fatal("expected error when tools set on a provider without tool support")
	}
	if !errors.Is(err, gollm.ErrToolsNotSupported) {
		t.Errorf("expected ErrToolsNotSupported, got %v", err)
	}
}

func TestChat_RejectsToolResultsInMessageWithSentinel(t *testing.T) {
	p := &OllamaProvider{model: "any"}
	_, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "x", Content: "y"}}},
		},
	})
	if err == nil || !errors.Is(err, gollm.ErrToolsNotSupported) {
		t.Errorf("expected ErrToolsNotSupported, got %v", err)
	}
}

// Images travel on a tool result, which this provider refuses, so a
// request carrying them fails rather than losing them.
func TestChat_RejectsToolResultImages(t *testing.T) {
	p := &OllamaProvider{model: "any"}
	_, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", ToolResults: []gollm.ToolResult{{
			CallID: "x",
			Images: []gollm.Image{{MediaType: "image/png", Data: []byte("x")}},
		}}}},
	})
	if !errors.Is(err, gollm.ErrToolsNotSupported) {
		t.Errorf("expected ErrToolsNotSupported, got %v", err)
	}
	if gollm.SupportsImages("ollama", "llava:7b", nil) {
		t.Error("SupportsImages(ollama) = true for a provider that takes no tool results")
	}
}
