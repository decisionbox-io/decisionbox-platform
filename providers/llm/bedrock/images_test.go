package bedrock

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

var testImage = []gollm.Image{{MediaType: "image/png", Data: []byte("\x89PNG fake")}}

func TestAnthropic_ToolResultImages_InsideToolResultBlock(t *testing.T) {
	mock, p := capturingClient(nil)
	p.promptCache = true
	_, err := p.chatAnthropic(context.Background(), gollm.ChatRequest{
		Model: p.model,
		Messages: []gollm.Message{
			{Role: "user", Content: "show me page 1"},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "toolu_x", Name: "view_image"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "toolu_x", Content: "page 1", Images: testImage}}},
		},
	})
	if err != nil {
		t.Fatalf("chatAnthropic: %v", err)
	}
	var body struct {
		Messages []struct {
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(mock.lastBody, &body); err != nil {
		t.Fatal(err)
	}
	var blocks []struct {
		Type         string                   `json:"type"`
		Content      []map[string]interface{} `json:"content"`
		CacheControl map[string]interface{}   `json:"cache_control"`
	}
	if err := json.Unmarshal(body.Messages[2].Content, &blocks); err != nil {
		t.Fatalf("tool_result message: %v\n%s", err, body.Messages[2].Content)
	}
	if len(blocks) != 1 || blocks[0].Type != "tool_result" || len(blocks[0].Content) != 2 {
		t.Fatalf("blocks = %+v", blocks)
	}
	if blocks[0].Content[0]["type"] != "text" || blocks[0].Content[1]["type"] != "image" {
		t.Errorf("content = %v, want text then image", blocks[0].Content)
	}
	src, _ := blocks[0].Content[1]["source"].(map[string]interface{})
	if src["type"] != "base64" || src["media_type"] != "image/png" || src["data"] != "iVBORyBmYWtl" {
		t.Errorf("image source = %v", src)
	}
	// The cache breakpoint still lands on the final block of the last message.
	if blocks[0].CacheControl == nil {
		t.Error("cache breakpoint lost from the tool_result block")
	}
}

func TestAnthropic_ToolResultWithoutImages_StringContent(t *testing.T) {
	mock, p := capturingClient(nil)
	_, err := p.chatAnthropic(context.Background(), gollm.ChatRequest{
		Model:    p.model,
		Messages: []gollm.Message{{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "toolu_x", Content: "rows: 3"}}}},
	})
	if err != nil {
		t.Fatalf("chatAnthropic: %v", err)
	}
	if !strings.Contains(string(mock.lastBody), `"content":"rows: 3"`) {
		t.Errorf("tool_result content must stay a string without images: %s", mock.lastBody)
	}
}

func TestOpenAICompat_ToolResultImages_FollowAsUserMessage(t *testing.T) {
	mock, p := capturingClient([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{}}`))
	_, err := p.chatOpenAICompat(context.Background(), gollm.ChatRequest{
		Model: "qwen.qwen3-32b-v1:0",
		Messages: []gollm.Message{
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "call_1", Name: "view_image"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "call_1", Content: "page 1", Images: testImage}}},
		},
	})
	if err != nil {
		t.Fatalf("chatOpenAICompat: %v", err)
	}
	var body struct {
		Messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(mock.lastBody, &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Messages) != 3 || body.Messages[1].Role != "tool" || body.Messages[2].Role != "user" {
		t.Fatalf("messages = %s", mock.lastBody)
	}
	if !strings.Contains(string(body.Messages[2].Content), `"url":"data:image/png;base64,iVBORyBmYWtl"`) {
		t.Errorf("image message = %s", body.Messages[2].Content)
	}
}

func TestSupportsImages_Bedrock(t *testing.T) {
	cases := []struct {
		model, wireOverride string
		want                bool
	}{
		{"anthropic.claude-sonnet-4-6-v1:0", "", true},
		{"us.anthropic.claude-sonnet-4-6-v1:0", "", true},           // inference-profile alias
		{"us.anthropic.claude-future-model-v9:0", "", true},         // family inferrer → Anthropic wire
		{"qwen.qwen3-32b-v1:0", "", false},                          // OpenAI-compatible, not marked
		{"custom-imported-model", "", false},                        // wire unknown
		{"custom-imported-model", "anthropic", true},                // the override Chat honours too
		{"custom-imported-model", "openai-compat", false},           // uncatalogued on the OpenAI wire
		{"anthropic.claude-sonnet-4-6-v1:0", "openai-compat", true}, // catalog wire beats the override, as in dispatch
	}
	for _, c := range cases {
		cfg := gollm.ProviderConfig{"wire_override": c.wireOverride}
		if got := gollm.SupportsImages(providerName, c.model, cfg); got != c.want {
			t.Errorf("SupportsImages(bedrock, %q, wire_override=%q) = %v, want %v", c.model, c.wireOverride, got, c.want)
		}
	}
	if !gollm.SupportsImages(providerName, "qwen.qwen3-32b-v1:0", gollm.ProviderConfig{gollm.ImageInputKey: "true"}) {
		t.Error("the operator override must turn images on")
	}
}
