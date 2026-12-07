package anthropicwire

import (
	"encoding/json"
	"reflect"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestSystemField(t *testing.T) {
	if got := SystemField("sys", false); got != "sys" {
		t.Errorf("caching off: got %#v, want the plain string", got)
	}
	got, ok := SystemField("sys", true).([]map[string]interface{})
	if !ok || len(got) != 1 {
		t.Fatalf("caching on: got %#v, want one text block", SystemField("sys", true))
	}
	if got[0]["type"] != "text" || got[0]["text"] != "sys" || !reflect.DeepEqual(got[0]["cache_control"], map[string]interface{}{"type": "ephemeral"}) {
		t.Errorf("block = %#v", got[0])
	}
}

func TestCacheConversationTail(t *testing.T) {
	if CacheConversationTail(1) {
		t.Error("a single-message request has no prefix to reuse; it must not pay the cache-write premium")
	}
	if !CacheConversationTail(2) {
		t.Error("a multi-turn request re-sends its prefix next call; it must be cached")
	}
}

func TestMarkLastMessage(t *testing.T) {
	msgs := []map[string]interface{}{
		{"role": "user", "content": "first"},
		{"role": "assistant", "content": "reply"},
		{"role": "user", "content": "second"},
	}
	MarkLastMessage(msgs)
	if msgs[0]["content"] != "first" || msgs[1]["content"] != "reply" {
		t.Error("only the last message may carry the breakpoint")
	}
	blocks, ok := msgs[2]["content"].([]map[string]interface{})
	if !ok || len(blocks) != 1 || blocks[0]["text"] != "second" || blocks[0]["cache_control"] == nil {
		t.Fatalf("last message = %#v", msgs[2])
	}

	withBlocks := []map[string]interface{}{{"role": "user", "content": []map[string]interface{}{
		{"type": "tool_result", "tool_use_id": "a", "content": "x"},
		{"type": "text", "text": "y"},
	}}}
	MarkLastMessage(withBlocks)
	bl := withBlocks[0]["content"].([]map[string]interface{})
	if bl[0]["cache_control"] != nil || bl[1]["cache_control"] == nil {
		t.Errorf("breakpoint must sit on the final block only: %#v", bl)
	}

	empty := []map[string]interface{}{{"role": "user", "content": ""}}
	MarkLastMessage(empty)
	if empty[0]["content"] != "" {
		t.Error("empty content must stay empty")
	}
	MarkLastMessage(nil) // must not panic
}

func TestToolChoice(t *testing.T) {
	cases := []struct {
		choice          string
		disableParallel bool
		want            map[string]interface{}
	}{
		{"", false, nil},
		{"auto", false, nil},
		{"auto", true, map[string]interface{}{"type": "auto", "disable_parallel_tool_use": true}},
		{"any", false, map[string]interface{}{"type": "any"}},
		{"required", true, map[string]interface{}{"type": "any", "disable_parallel_tool_use": true}},
		{"none", true, map[string]interface{}{"type": "none"}},
		{"emit", false, map[string]interface{}{"type": "tool", "name": "emit"}},
		{"emit", true, map[string]interface{}{"type": "tool", "name": "emit", "disable_parallel_tool_use": true}},
	}
	for _, c := range cases {
		if got := ToolChoice(c.choice, c.disableParallel); !reflect.DeepEqual(got, c.want) {
			t.Errorf("ToolChoice(%q, %v) = %#v, want %#v", c.choice, c.disableParallel, got, c.want)
		}
	}
}

// Anthropic's input_tokens counts only the uncached tail of the prompt; the
// neutral Usage reports the total so window and budget arithmetic is the
// same with or without caching.
func TestUsageToLLM(t *testing.T) {
	var u Usage
	if err := json.Unmarshal([]byte(`{"input_tokens":50,"output_tokens":20,"cache_creation_input_tokens":300,"cache_read_input_tokens":4000}`), &u); err != nil {
		t.Fatal(err)
	}
	want := gollm.Usage{InputTokens: 4350, OutputTokens: 20, CacheReadTokens: 4000, CacheWriteTokens: 300}
	if got := u.ToLLM(); got != want {
		t.Errorf("ToLLM() = %+v, want %+v", got, want)
	}
}

// Claude models that think report the thinking share of output_tokens in
// output_tokens_details.thinking_tokens (shape taken from a live Bedrock
// Opus 5.5 response). OutputTokens stays the inclusive total.
func TestUsageToLLM_ThinkingTokens(t *testing.T) {
	var u Usage
	body := `{"input_tokens":689,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1069,"output_tokens_details":{"thinking_tokens":472},"service_tier":"standard"}`
	if err := json.Unmarshal([]byte(body), &u); err != nil {
		t.Fatal(err)
	}
	want := gollm.Usage{InputTokens: 689, OutputTokens: 1069, ReasoningTokens: 472}
	if got := u.ToLLM(); got != want {
		t.Errorf("ToLLM() = %+v, want %+v", got, want)
	}
}

func TestToolResultContent(t *testing.T) {
	if got := ToolResultContent(gollm.ToolResult{CallID: "a", Content: "rows: 3"}); got != "rows: 3" {
		t.Errorf("no images: got %#v, want the plain string (unchanged wire shape)", got)
	}

	png := []byte("\x89PNG fake")
	got, ok := ToolResultContent(gollm.ToolResult{
		CallID:  "a",
		Content: "page 1",
		Images:  []gollm.Image{{MediaType: "image/png", Data: png}, {MediaType: "image/jpeg", Data: []byte("jpg")}},
	}).([]map[string]interface{})
	if !ok || len(got) != 3 {
		t.Fatalf("with images: got %#v, want text + 2 image blocks", got)
	}
	if got[0]["type"] != "text" || got[0]["text"] != "page 1" {
		t.Errorf("first block = %#v, want the text", got[0])
	}
	want := map[string]interface{}{
		"type":   "image",
		"source": map[string]interface{}{"type": "base64", "media_type": "image/png", "data": "iVBORyBmYWtl"},
	}
	if !reflect.DeepEqual(got[1], want) {
		t.Errorf("image block = %#v, want %#v", got[1], want)
	}
	if src := got[2]["source"].(map[string]interface{}); src["media_type"] != "image/jpeg" {
		t.Errorf("second image = %#v", got[2])
	}

	// The API rejects an empty text block, so an image-only result has none.
	only, _ := ToolResultContent(gollm.ToolResult{Images: []gollm.Image{{MediaType: "image/png", Data: png}}}).([]map[string]interface{})
	if len(only) != 1 || only[0]["type"] != "image" {
		t.Errorf("image-only result = %#v, want one image block", only)
	}
}
