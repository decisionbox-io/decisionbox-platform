package vertexai

import (
	"context"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// Claude on Vertex speaks the same Messages API as Bedrock and the direct
// API, so tools, tool results and structured output use the shared
// anthropicwire plumbing. These pin the Vertex request and response sides.

func TestClaude_ToolRoundTripOnTheWire(t *testing.T) {
	reply := `{"model":"claude-sonnet-4-6","stop_reason":"tool_use","content":[
		{"type":"text","text":"Let me check."},
		{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{"city":"Paris"}}],
		"usage":{"input_tokens":20,"output_tokens":10}}`
	srv, cap := geminiServer(t, reply)
	p := newTestProviderWithURL(srv.URL, "claude-sonnet-4-6")
	resp, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", Content: "weather?"},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "toolu_0", Name: "get_weather", Input: map[string]interface{}{"city": "Rome"}}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "toolu_0", Content: "rain", IsError: true}}},
		},
		Tools:      []gollm.ToolDefinition{testWeatherTool},
		ToolChoice: "any",
	})
	if err != nil {
		t.Fatal(err)
	}
	if get(t, cap.body, "tools", 0, "name") != "get_weather" || get(t, cap.body, "tools", 0, "input_schema", "type") != "object" {
		t.Errorf("tools = %#v", cap.body["tools"])
	}
	if get(t, cap.body, "tool_choice", "type") != "any" {
		t.Errorf("tool_choice = %#v", cap.body["tool_choice"])
	}
	use := get(t, cap.body, "messages", 1, "content", 0)
	if get(t, use, "type") != "tool_use" || get(t, use, "id") != "toolu_0" {
		t.Errorf("replayed call = %#v", use)
	}
	res := get(t, cap.body, "messages", 2, "content", 0)
	if get(t, res, "type") != "tool_result" || get(t, res, "tool_use_id") != "toolu_0" || get(t, res, "is_error") != true {
		t.Errorf("tool result = %#v", res)
	}
	if resp.Content != "Let me check." || len(resp.ToolCalls) != 1 || resp.ToolCalls[0].ID != "toolu_1" || resp.ToolCalls[0].Input["city"] != "Paris" {
		t.Errorf("resp = %+v", resp)
	}
	if resp.StopReason != "tool_use" {
		t.Errorf("stop = %q", resp.StopReason)
	}
}

func TestClaude_StructuredOutputIsAForcedTool(t *testing.T) {
	reply := `{"model":"claude-sonnet-4-6","stop_reason":"tool_use","content":[
		{"type":"tool_use","id":"toolu_1","name":"scores","input":{"apple":7}}],"usage":{"input_tokens":5,"output_tokens":5}}`
	srv, cap := geminiServer(t, reply)
	p := newTestProviderWithURL(srv.URL, "claude-sonnet-4-6")
	resp, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages:       []gollm.Message{{Role: "user", Content: "rate"}},
		ResponseFormat: &gollm.ResponseFormat{Name: "scores", Schema: map[string]interface{}{"type": "object"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if get(t, cap.body, "tool_choice", "name") != "scores" || get(t, cap.body, "tool_choice", "disable_parallel_tool_use") != true {
		t.Errorf("tool_choice = %#v", cap.body["tool_choice"])
	}
	if resp.Content != `{"apple":7}` || len(resp.ToolCalls) != 0 {
		t.Errorf("the forced tool's input must come back as the content: %+v", resp)
	}
}

func TestClaude_ToolResultImagesBecomeImageBlocks(t *testing.T) {
	srv, cap := geminiServer(t, `{"model":"m","stop_reason":"end_turn","content":[{"type":"text","text":"red"}]}`)
	p := newTestProviderWithURL(srv.URL, "claude-sonnet-4-6")
	if _, err := p.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{
		{Role: "user", Content: "shot"},
		{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "c1", Name: "take_screenshot"}}},
		{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "c1", Content: "attached", Images: []gollm.Image{{MediaType: "image/png", Data: []byte("PNG")}}}}},
	}, Tools: []gollm.ToolDefinition{{Name: "take_screenshot"}}}); err != nil {
		t.Fatal(err)
	}
	img := get(t, cap.body, "messages", 2, "content", 0, "content", 1)
	if get(t, img, "type") != "image" || get(t, img, "source", "media_type") != "image/png" {
		t.Errorf("image block = %#v", img)
	}
}
