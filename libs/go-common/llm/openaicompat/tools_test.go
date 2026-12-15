package openaicompat

import (
	"encoding/json"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestBuildRequestBody_NoTools_OmitsToolFields(t *testing.T) {
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", Content: "hi"}},
	})
	raw, _ := json.Marshal(body)
	if contains(raw, "tools") || contains(raw, "tool_choice") {
		t.Errorf("empty Tools should omit fields from wire: %s", raw)
	}
}

func TestBuildRequestBody_Tools_MappedToFunctionArray(t *testing.T) {
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Tools: []gollm.ToolDefinition{{
			Name:        "inspect_table",
			Description: "fetch DDL",
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"tables": map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}},
				},
			},
		}},
	})
	if len(body.Tools) != 1 {
		t.Fatalf("tools = %d", len(body.Tools))
	}
	if body.Tools[0].Type != "function" {
		t.Errorf("type = %q", body.Tools[0].Type)
	}
	if body.Tools[0].Function.Name != "inspect_table" {
		t.Errorf("name = %q", body.Tools[0].Function.Name)
	}
	if body.Tools[0].Function.Parameters == nil {
		t.Error("parameters lost")
	}
}

func TestBuildRequestBody_ToolResults_EmitAsToolRole(t *testing.T) {
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", Content: "check"},
			{Role: "user", ToolResults: []gollm.ToolResult{
				{CallID: "call_1", Content: "tables: users, orders"},
				{CallID: "call_2", Content: "err", IsError: true},
			}},
		},
	})
	// Expect 3 messages: the first user + two role=tool (one per result).
	if len(body.Messages) != 3 {
		t.Fatalf("messages = %d", len(body.Messages))
	}
	tool1 := body.Messages[1]
	if tool1.Role != "tool" || tool1.ToolCallID != "call_1" || tool1.Content != "tables: users, orders" {
		t.Errorf("tool1 = %+v", tool1)
	}
	tool2 := body.Messages[2]
	if tool2.Role != "tool" || tool2.ToolCallID != "call_2" {
		t.Errorf("tool2 = %+v", tool2)
	}
}

func TestTranslateToolChoice(t *testing.T) {
	cases := []struct {
		in       string
		expected interface{}
	}{
		{"", nil},
		{"auto", nil},
		{"any", "required"},
		{"required", "required"},
		{"none", "none"},
	}
	for _, c := range cases {
		got := translateToolChoice(c.in)
		if got != c.expected {
			t.Errorf("translateToolChoice(%q) = %v, want %v", c.in, got, c.expected)
		}
	}
	// Named-tool → structured map.
	got := translateToolChoice("my_tool")
	gm, ok := got.(map[string]interface{})
	if !ok {
		t.Fatalf("specific name should produce map, got %T", got)
	}
	if gm["type"] != "function" {
		t.Errorf("type = %v", gm["type"])
	}
}

func TestParseResponseBody_ToolCalls_Decoded(t *testing.T) {
	raw := []byte(`{
		"id": "cmpl-1",
		"model": "gpt-4o",
		"choices": [{
			"index": 0,
			"message": {
				"role": "assistant",
				"content": "",
				"tool_calls": [
					{"id":"call_1","type":"function","function":{"name":"inspect_table","arguments":"{\"tables\":[\"users\"]}"}}
				]
			},
			"finish_reason": "tool_calls"
		}],
		"usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
	}`)
	resp, err := ParseResponseBody(raw)
	if err != nil {
		t.Fatalf("ParseResponseBody: %v", err)
	}
	if resp.StopReason != "tool_calls" {
		t.Errorf("StopReason = %q", resp.StopReason)
	}
	if len(resp.ToolCalls) != 1 {
		t.Fatalf("ToolCalls len = %d", len(resp.ToolCalls))
	}
	tc := resp.ToolCalls[0]
	if tc.ID != "call_1" || tc.Name != "inspect_table" {
		t.Errorf("ToolCall = %+v", tc)
	}
	tables, ok := tc.Input["tables"].([]interface{})
	if !ok || len(tables) != 1 || tables[0] != "users" {
		t.Errorf("Input = %+v", tc.Input)
	}
}

func TestParseResponseBody_UnknownToolTypeSkipped(t *testing.T) {
	raw := []byte(`{
		"model":"x",
		"choices":[{
			"message":{"role":"assistant","content":"","tool_calls":[
				{"id":"c1","type":"code_interpreter","function":{"name":"x","arguments":"{}"}}
			]}
		}],
		"usage":{}
	}`)
	resp, err := ParseResponseBody(raw)
	if err != nil {
		t.Fatalf("ParseResponseBody: %v", err)
	}
	if len(resp.ToolCalls) != 0 {
		t.Errorf("unknown tool type should be skipped, got %+v", resp.ToolCalls)
	}
}

func TestParseResponseBody_BadArgumentsJSON_EmptyInput(t *testing.T) {
	raw := []byte(`{
		"model":"x",
		"choices":[{
			"message":{"role":"assistant","content":"","tool_calls":[
				{"id":"c1","type":"function","function":{"name":"x","arguments":"not json"}}
			]}
		}],
		"usage":{}
	}`)
	resp, _ := ParseResponseBody(raw)
	if len(resp.ToolCalls) != 1 {
		t.Fatalf("ToolCalls len = %d", len(resp.ToolCalls))
	}
	if resp.ToolCalls[0].Input != nil {
		t.Errorf("bad JSON should parse to nil Input, got %+v", resp.ToolCalls[0].Input)
	}
}

func contains(haystack []byte, needle string) bool {
	// simple substring match — avoid bytes.Contains to skip a dep
	s := string(haystack)
	for i := 0; i+len(needle) <= len(s); i++ {
		if s[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

// On this wire a tool call's arguments arrive as a JSON-encoded STRING, so
// they are decoded a second time — and would round there even when the
// request that asked for them was forwarded exactly. 2^53 + 1 is the
// smallest integer float64 cannot represent.
func TestParseResponseBody_ToolArgumentsKeepLargeIntegers(t *testing.T) {
	const big = "9007199254740993"
	raw := []byte(`{
		"model":"x",
		"choices":[{
			"message":{"role":"assistant","content":"","tool_calls":[
				{"id":"c1","type":"function","function":{"name":"fetch_row","arguments":"{\"id\":` + big + `}"}}
			]},
			"finish_reason":"tool_calls"
		}],
		"usage":{}
	}`)
	resp, err := ParseResponseBody(raw)
	if err != nil {
		t.Fatalf("ParseResponseBody: %v", err)
	}
	if len(resp.ToolCalls) != 1 {
		t.Fatalf("ToolCalls len = %d", len(resp.ToolCalls))
	}
	out, err := json.Marshal(resp.ToolCalls[0].Input)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !contains(out, big) {
		t.Errorf("tool arguments = %s, want the exact %s", out, big)
	}
}

// A request without images must marshal exactly as it did before images
// existed: provider prompt caches key on the prefix bytes.
func TestBuildRequestBody_NoImages_ByteIdentical(t *testing.T) {
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", Content: "check"},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "call_1", Name: "run", Input: map[string]interface{}{"q": 1}}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "call_1", Content: "rows: 3"}}},
		},
	})
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"model":"gpt-4o","messages":[{"role":"user","content":"check"},` +
		`{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"run","arguments":"{\"q\":1}"}}]},` +
		`{"role":"tool","content":"rows: 3","tool_call_id":"call_1"}]}`
	if string(raw) != want {
		t.Errorf("body =\n%s\nwant\n%s", raw, want)
	}
}

func TestBuildRequestBody_ToolImages_FollowGroupAsOneUserMessage(t *testing.T) {
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", ToolResults: []gollm.ToolResult{
				{CallID: "call_1", Content: "rendered page 1", Images: []gollm.Image{{MediaType: "image/png", Data: []byte("\x89PNG fake")}}},
				{CallID: "call_2", Content: "no picture here"},
				{CallID: "call_3", Content: "two shots", Images: []gollm.Image{
					{MediaType: "image/jpeg", Data: []byte("a")},
					{MediaType: "image/webp", Data: []byte("b")},
				}},
			}},
			{Role: "user", Content: "next"},
		},
	})
	// Three tool messages, then the image message, then the next turn.
	if len(body.Messages) != 5 {
		t.Fatalf("messages = %d, want 5", len(body.Messages))
	}
	for i, id := range []string{"call_1", "call_2", "call_3"} {
		m := body.Messages[i]
		if m.Role != "tool" || m.ToolCallID != id || m.Parts != nil {
			t.Errorf("message %d = %+v, want a plain tool message for %s", i, m, id)
		}
	}
	if body.Messages[0].Content != "rendered page 1" {
		t.Errorf("tool text changed: %q", body.Messages[0].Content)
	}

	raw, err := json.Marshal(body.Messages[3])
	if err != nil {
		t.Fatal(err)
	}
	want := `{"role":"user","content":[` +
		`{"type":"text","text":"Images returned by tool call call_1:"},` +
		`{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORyBmYWtl"}},` +
		`{"type":"text","text":"Images returned by tool call call_3:"},` +
		`{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,YQ=="}},` +
		`{"type":"image_url","image_url":{"url":"data:image/webp;base64,Yg=="}}]}`
	if string(raw) != want {
		t.Errorf("image message =\n%s\nwant\n%s", raw, want)
	}
	if body.Messages[4].Content != "next" {
		t.Errorf("following turn = %+v", body.Messages[4])
	}
}

// Each group of tool results gets its own image message, placed right
// after that group, so a later turn's images never move earlier.
func TestBuildRequestBody_ToolImages_OnePerGroup(t *testing.T) {
	img := []gollm.Image{{MediaType: "image/png", Data: []byte("x")}}
	body := BuildRequestBody("gpt-4o", gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "a", Content: "1", Images: img}}},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "b", Name: "run"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "b", Content: "2", Images: img}}},
		},
	})
	roles := make([]string, len(body.Messages))
	for i, m := range body.Messages {
		roles[i] = m.Role
	}
	want := []string{"tool", "user", "assistant", "tool", "user"}
	if len(roles) != len(want) {
		t.Fatalf("roles = %v, want %v", roles, want)
	}
	for i := range want {
		if roles[i] != want[i] {
			t.Fatalf("roles = %v, want %v", roles, want)
		}
	}
	if body.Messages[1].Parts == nil || body.Messages[4].Parts == nil {
		t.Error("each image message must carry parts")
	}
}

// The response side never sets Parts, so parsing is unaffected.
func TestMessage_UnmarshalIgnoresParts(t *testing.T) {
	var m Message
	if err := json.Unmarshal([]byte(`{"role":"assistant","content":"hi"}`), &m); err != nil {
		t.Fatal(err)
	}
	if m.Content != "hi" || m.Parts != nil {
		t.Errorf("message = %+v", m)
	}
}
