package claude

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// captureClaudeBody serves one ok response and returns the raw request body.
func captureClaudeBody(t *testing.T, req gollm.ChatRequest) []byte {
	t.Helper()
	var raw []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ = io.ReadAll(r.Body)
		_ = json.NewEncoder(w).Encode(claudeResponse{Content: []claudeResponseContent{{Type: "text", Text: "ok"}}, StopReason: "end_turn"})
	}))
	defer server.Close()
	if _, err := newProviderAgainst(t, server).Chat(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestChat_ToolResultImages_InsideToolResultBlock(t *testing.T) {
	raw := captureClaudeBody(t, gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", ToolResults: []gollm.ToolResult{{
			CallID:  "c1",
			Content: "page 1 rendered",
			Images:  []gollm.Image{{MediaType: "image/png", Data: []byte("\x89PNG fake")}},
		}}}},
	})
	var body struct {
		Messages []struct {
			Content []struct {
				Type      string                   `json:"type"`
				ToolUseID string                   `json:"tool_use_id"`
				Content   []map[string]interface{} `json:"content"`
			} `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatalf("body is not the expected shape: %v\n%s", err, raw)
	}
	block := body.Messages[0].Content[0]
	if block.Type != "tool_result" || block.ToolUseID != "c1" || len(block.Content) != 2 {
		t.Fatalf("tool_result = %+v", block)
	}
	if block.Content[0]["type"] != "text" || block.Content[0]["text"] != "page 1 rendered" {
		t.Errorf("first part = %v, want the text", block.Content[0])
	}
	src, _ := block.Content[1]["source"].(map[string]interface{})
	if block.Content[1]["type"] != "image" || src["type"] != "base64" || src["media_type"] != "image/png" || src["data"] != "iVBORyBmYWtl" {
		t.Errorf("image part = %v", block.Content[1])
	}
}

// Without images the tool_result keeps its string content, and an empty one
// is still omitted — the request bytes are what they were before images.
func TestChat_ToolResultWithoutImages_Unchanged(t *testing.T) {
	raw := captureClaudeBody(t, gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", ToolResults: []gollm.ToolResult{
			{CallID: "c1", Content: "rows: 3"},
			{CallID: "c2"},
		}}},
	})
	if !strings.Contains(string(raw), `{"type":"tool_result","tool_use_id":"c1","content":"rows: 3"}`) {
		t.Errorf("text tool_result changed shape: %s", raw)
	}
	if !strings.Contains(string(raw), `{"type":"tool_result","tool_use_id":"c2"}`) {
		t.Errorf("empty tool_result must omit content: %s", raw)
	}
}

func TestSupportsImages_Claude(t *testing.T) {
	for _, model := range []string{"claude-sonnet-4-6", "claude-opus-5-5", "claude-not-yet-catalogued"} {
		if !gollm.SupportsImages("claude", model, nil) {
			t.Errorf("SupportsImages(claude, %q) = false, want true", model)
		}
	}
	if gollm.SupportsImages("claude", "claude-sonnet-4-6", gollm.ProviderConfig{gollm.ImageInputKey: "false"}) {
		t.Error("the operator override must turn images off")
	}
}
