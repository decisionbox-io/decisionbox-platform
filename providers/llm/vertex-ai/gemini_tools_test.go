package vertexai

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// geminiCapture serves one canned generateContent reply and records the
// request body and headers it received.
type geminiCapture struct {
	body   map[string]interface{}
	header http.Header
}

func geminiServer(t *testing.T, reply string) (*httptest.Server, *geminiCapture) {
	t.Helper()
	c := &geminiCapture{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		c.header = r.Header.Clone()
		if err := json.Unmarshal(raw, &c.body); err != nil {
			t.Errorf("request body is not JSON: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(reply))
	}))
	t.Cleanup(srv.Close)
	return srv, c
}

const geminiStopReply = `{"candidates":[{"content":{"role":"model","parts":[{"text":"done"}]},"finishReason":"STOP"}],
	"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2,"totalTokenCount":12}}`

var testWeatherTool = gollm.ToolDefinition{
	Name:        "get_weather",
	Description: "Weather for a city.",
	InputSchema: map[string]interface{}{
		"type":                 "object",
		"properties":           map[string]interface{}{"city": map[string]interface{}{"type": "string"}},
		"required":             []interface{}{"city"},
		"additionalProperties": false,
	},
}

// get walks a decoded JSON value by keys and indexes.
func get(t *testing.T, v interface{}, path ...interface{}) interface{} {
	t.Helper()
	for _, p := range path {
		switch k := p.(type) {
		case string:
			m, ok := v.(map[string]interface{})
			if !ok {
				t.Fatalf("at %v: not an object: %#v", p, v)
			}
			v = m[k]
		case int:
			a, ok := v.([]interface{})
			if !ok || k >= len(a) {
				t.Fatalf("at %v: not an array with that index: %#v", p, v)
			}
			v = a[k]
		}
	}
	return v
}

func TestGemini_ToolsAndToolChoiceOnTheWire(t *testing.T) {
	cases := []struct {
		choice  string
		mode    string
		allowed []interface{}
	}{
		{"", "", nil},
		{"auto", "", nil},
		{"any", "ANY", nil},
		{"required", "ANY", nil},
		{"none", "NONE", nil},
		{"get_weather", "ANY", []interface{}{"get_weather"}},
	}
	for _, c := range cases {
		srv, cap := geminiServer(t, geminiStopReply)
		p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
		_, err := p.Chat(context.Background(), gollm.ChatRequest{
			Messages: []gollm.Message{{Role: "user", Content: "weather?"}},
			Tools:    []gollm.ToolDefinition{testWeatherTool}, ToolChoice: c.choice,
		})
		if err != nil {
			t.Fatalf("choice %q: %v", c.choice, err)
		}
		decl := get(t, cap.body, "tools", 0, "functionDeclarations", 0)
		if get(t, decl, "name") != "get_weather" || get(t, decl, "description") != "Weather for a city." {
			t.Errorf("declaration = %#v", decl)
		}
		// The schema goes through as JSON Schema, untranslated.
		if get(t, decl, "parametersJsonSchema", "additionalProperties") != false {
			t.Errorf("parametersJsonSchema must carry the schema as written: %#v", decl)
		}
		tc, hasTC := cap.body["toolConfig"]
		if c.mode == "" {
			if hasTC {
				t.Errorf("choice %q: toolConfig = %#v, want the API default (absent)", c.choice, tc)
			}
			continue
		}
		if get(t, tc, "functionCallingConfig", "mode") != c.mode {
			t.Errorf("choice %q: mode = %v, want %s", c.choice, get(t, tc, "functionCallingConfig", "mode"), c.mode)
		}
		allowed, _ := get(t, tc, "functionCallingConfig").(map[string]interface{})["allowedFunctionNames"].([]interface{})
		if len(allowed) != len(c.allowed) || (len(allowed) > 0 && allowed[0] != c.allowed[0]) {
			t.Errorf("choice %q: allowedFunctionNames = %v, want %v", c.choice, allowed, c.allowed)
		}
	}
}

func TestGemini_FunctionCallsParsedWithSignatures(t *testing.T) {
	reply := `{"candidates":[{"content":{"role":"model","parts":[
		{"text":"Checking both."},
		{"functionCall":{"name":"get_weather","args":{"city":"Paris","days":12345678901234567890}},"thoughtSignature":"SIG-A"},
		{"functionCall":{"name":"get_weather","args":{"city":"Oslo"}}}]},"finishReason":"STOP"}],
		"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":20,"thoughtsTokenCount":30,"cachedContentTokenCount":40,"totalTokenCount":150}}`
	srv, _ := geminiServer(t, reply)
	p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
	resp, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", Content: "weather?"}}, Tools: []gollm.ToolDefinition{testWeatherTool},
	})
	if err != nil {
		t.Fatal(err)
	}
	if resp.StopReason != "tool_use" {
		t.Errorf("stop = %q, want tool_use", resp.StopReason)
	}
	if resp.Content != "Checking both." {
		t.Errorf("content = %q", resp.Content)
	}
	if len(resp.ToolCalls) != 2 {
		t.Fatalf("calls = %+v", resp.ToolCalls)
	}
	a, b := resp.ToolCalls[0], resp.ToolCalls[1]
	if a.Name != "get_weather" || a.Input["city"] != "Paris" || b.Input["city"] != "Oslo" {
		t.Errorf("calls = %+v", resp.ToolCalls)
	}
	// Only the first parallel call carries the signature, and it must be kept.
	if a.Signature != "SIG-A" || b.Signature != "" {
		t.Errorf("signatures = %q, %q; want SIG-A and none", a.Signature, b.Signature)
	}
	// v1 does not number calls: the IDs are minted, unique, and marked.
	if a.ID == b.ID || !strings.HasPrefix(a.ID, syntheticCallPrefix) || !strings.HasPrefix(b.ID, syntheticCallPrefix) {
		t.Errorf("ids = %q, %q", a.ID, b.ID)
	}
	// Integers past 2^53 survive the decode.
	if n, ok := a.Input["days"].(json.Number); !ok || n.String() != "12345678901234567890" {
		t.Errorf("days = %#v, want the exact number", a.Input["days"])
	}
	// Thinking is billed as output; the cache read is part of the prompt.
	want := gollm.Usage{InputTokens: 100, OutputTokens: 50, CacheReadTokens: 40, ReasoningTokens: 30}
	if resp.Usage != want {
		t.Errorf("usage = %+v, want %+v", resp.Usage, want)
	}
}

func TestGemini_ModelIDsAreEchoedOnlyWhenTheModelGaveThem(t *testing.T) {
	reply := `{"candidates":[{"content":{"parts":[{"functionCall":{"id":"fc-7","name":"get_weather","args":{}}}]},"finishReason":"STOP"}]}`
	srv, _ := geminiServer(t, reply)
	p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
	resp, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", Content: "x"}}, Tools: []gollm.ToolDefinition{testWeatherTool},
	})
	if err != nil {
		t.Fatal(err)
	}
	if resp.ToolCalls[0].ID != "fc-7" {
		t.Errorf("id = %q, want the model's own", resp.ToolCalls[0].ID)
	}
}

func TestGemini_HistoryReplaysCallsAndResultsInOrder(t *testing.T) {
	srv, cap := geminiServer(t, geminiStopReply)
	p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
	calls := []gollm.ToolCall{
		{ID: syntheticCallPrefix + "x-0", Name: "get_weather", Input: map[string]interface{}{"city": "Paris"}, Signature: "SIG-A"},
		{ID: "fc-2", Name: "lookup", Input: nil},
	}
	_, err := p.Chat(context.Background(), gollm.ChatRequest{
		SystemPrompt: "be brief",
		Messages: []gollm.Message{
			{Role: "user", Content: "weather?"},
			{Role: "assistant", Content: "Checking.", ToolCalls: calls},
			// Results arrive out of order, one an error, plus a result for
			// a call that is not in the turn (a caller's dropped call).
			{Role: "user", Content: "carry on", ToolResults: []gollm.ToolResult{
				{CallID: "fc-2", Content: "not found", IsError: true},
				{CallID: "dropped-9", Content: "cap exceeded", IsError: true},
				{CallID: syntheticCallPrefix + "x-0", Content: `{"temp":17}`},
			}},
		},
		Tools: []gollm.ToolDefinition{testWeatherTool},
	})
	if err != nil {
		t.Fatal(err)
	}
	if get(t, cap.body, "systemInstruction", "parts", 0, "text") != "be brief" {
		t.Errorf("systemInstruction = %#v", cap.body["systemInstruction"])
	}
	contents := get(t, cap.body, "contents").([]interface{})
	if len(contents) != 3 {
		t.Fatalf("contents = %d, want 3: %#v", len(contents), contents)
	}
	model := contents[1]
	if get(t, model, "role") != "model" || get(t, model, "parts", 0, "text") != "Checking." {
		t.Errorf("model turn = %#v", model)
	}
	first := get(t, model, "parts", 1)
	if get(t, first, "thoughtSignature") != "SIG-A" || get(t, first, "functionCall", "name") != "get_weather" {
		t.Errorf("first call part = %#v, want its signature replayed", first)
	}
	if _, has := get(t, first, "functionCall").(map[string]interface{})["id"]; has {
		t.Errorf("a minted id must not be sent: %#v", first)
	}
	second := get(t, model, "parts", 2)
	if get(t, second, "functionCall", "id") != "fc-2" {
		t.Errorf("the model's own id must be echoed: %#v", second)
	}
	if args, ok := get(t, second, "functionCall", "args").(map[string]interface{}); !ok || len(args) != 0 {
		t.Errorf("a nil input must go out as an empty object: %#v", second)
	}
	if _, has := second.(map[string]interface{})["thoughtSignature"]; has {
		t.Errorf("only the first parallel call carries a signature: %#v", second)
	}

	user := contents[2]
	parts := get(t, user, "parts").([]interface{})
	if get(t, user, "role") != "user" || len(parts) != 4 {
		t.Fatalf("results turn = %#v", user)
	}
	// In call order, named after the call they answer.
	r0, r1 := get(t, parts[0], "functionResponse"), get(t, parts[1], "functionResponse")
	if get(t, r0, "name") != "get_weather" || get(t, r0, "response", "output") != `{"temp":17}` {
		t.Errorf("first result = %#v", r0)
	}
	if _, has := r0.(map[string]interface{})["id"]; has {
		t.Errorf("a minted id must not be sent on a result: %#v", r0)
	}
	if get(t, r1, "name") != "lookup" || get(t, r1, "id") != "fc-2" || get(t, r1, "response", "error") != "not found" {
		t.Errorf("second result = %#v", r1)
	}
	if txt, _ := get(t, parts[2], "text").(string); !strings.Contains(txt, "dropped-9") || !strings.Contains(txt, "cap exceeded") {
		t.Errorf("an unmatched result must travel as text: %#v", parts[2])
	}
	if get(t, parts[3], "text") != "carry on" {
		t.Errorf("the message text follows the results: %#v", parts[3])
	}
}

func TestGemini_ImagesNestInTheFunctionResponse(t *testing.T) {
	srv, cap := geminiServer(t, geminiStopReply)
	p := newTestProviderWithURL(srv.URL, "gemini-4-hydrogen")
	_, err := p.Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{
			{Role: "user", Content: "shot"},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: "c1", Name: "take_screenshot"}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "c1", Content: "attached",
				Images: []gollm.Image{{MediaType: "image/png", Data: []byte("PNG")}, {MediaType: "image/jpeg", Data: []byte("JPG")}}}}},
		},
		Tools: []gollm.ToolDefinition{{Name: "take_screenshot"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	fr := get(t, cap.body, "contents", 2, "parts", 0, "functionResponse")
	if get(t, fr, "response", "output") != "attached" {
		t.Errorf("response = %#v", get(t, fr, "response"))
	}
	refs := get(t, fr, "response", "images").([]interface{})
	blobs := get(t, fr, "parts").([]interface{})
	if len(refs) != 2 || len(blobs) != 2 {
		t.Fatalf("refs=%#v parts=%#v", refs, blobs)
	}
	for i, want := range []struct{ mime, data string }{{"image/png", "UE5H"}, {"image/jpeg", "SlBH"}} {
		blob := get(t, blobs[i], "inlineData")
		if get(t, blob, "mimeType") != want.mime || get(t, blob, "data") != want.data {
			t.Errorf("blob %d = %#v", i, blob)
		}
		if get(t, refs[i], "$ref") != get(t, blob, "displayName") {
			t.Errorf("ref %d does not name its blob: %#v vs %#v", i, refs[i], blob)
		}
	}
}

func TestGemini_UnmatchedResultWithImagesIsAnError(t *testing.T) {
	p := newTestProvider("http://unused", "gemini-4-hydrogen")
	_, err := p.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{
		{Role: "user", ToolResults: []gollm.ToolResult{{CallID: "c1", Images: []gollm.Image{{MediaType: "image/png", Data: []byte("x")}}}}},
	}})
	if err == nil || !strings.Contains(err.Error(), "carries images") {
		t.Errorf("err = %v, want a refusal rather than a dropped image", err)
	}
}

func TestGemini_StructuredOutputOnlyWithoutTools(t *testing.T) {
	schema := map[string]interface{}{"type": "object", "additionalProperties": map[string]interface{}{"type": "number"}}
	rf := &gollm.ResponseFormat{Name: "scores", Schema: schema}

	srv, cap := geminiServer(t, geminiStopReply)
	p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
	if _, err := p.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}}, ResponseFormat: rf}); err != nil {
		t.Fatal(err)
	}
	gc := get(t, cap.body, "generationConfig")
	if get(t, gc, "responseMimeType") != "application/json" {
		t.Errorf("responseMimeType = %#v", gc)
	}
	if get(t, gc, "responseJsonSchema", "additionalProperties", "type") != "number" {
		t.Errorf("responseJsonSchema must carry the schema as written, open maps included: %#v", gc)
	}

	srv2, cap2 := geminiServer(t, geminiStopReply)
	p2 := newTestProviderWithURL(srv2.URL, "gemini-4-neon")
	if _, err := p2.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}},
		ResponseFormat: rf, Tools: []gollm.ToolDefinition{testWeatherTool}}); err != nil {
		t.Fatal(err)
	}
	gc2 := get(t, cap2.body, "generationConfig").(map[string]interface{})
	if _, has := gc2["responseJsonSchema"]; has {
		t.Errorf("the caller's tools win over a ResponseFormat: %#v", gc2)
	}
}

// A Prose format (multi-line Markdown in its strings) is not enforced: JSON
// mode, with the schema appended to the system instruction so its field rules
// still reach the model.
func TestGemini_ProseFormatIsJSONModeWithSchemaInstruction(t *testing.T) {
	schema := map[string]interface{}{"type": "object", "properties": map[string]interface{}{
		"description": map[string]interface{}{"type": "string", "description": "Markdown; name every figure"}}}

	for _, system := range []string{"", "You are an analyst."} {
		srv, cap := geminiServer(t, geminiStopReply)
		p := newTestProviderWithURL(srv.URL, "gemini-4-carbon")
		if _, err := p.Chat(context.Background(), gollm.ChatRequest{SystemPrompt: system,
			Messages:       []gollm.Message{{Role: "user", Content: "x"}},
			ResponseFormat: &gollm.ResponseFormat{Name: "insights", Schema: schema, Prose: true}}); err != nil {
			t.Fatal(err)
		}
		gc := get(t, cap.body, "generationConfig").(map[string]interface{})
		if gc["responseMimeType"] != "application/json" {
			t.Errorf("system %q: a Prose format still asks for JSON: %#v", system, gc)
		}
		if _, has := gc["responseJsonSchema"]; has {
			t.Errorf("system %q: a Prose format must not be enforced: %#v", system, gc)
		}
		parts := get(t, cap.body, "systemInstruction", "parts").([]interface{})
		last := parts[len(parts)-1].(map[string]interface{})["text"].(string)
		if !strings.Contains(last, "Markdown; name every figure") || !strings.Contains(last, "JSON Schema") {
			t.Errorf("system %q: the schema must reach the model as instructions: %q", system, last)
		}
		if system != "" && parts[0].(map[string]interface{})["text"] != system {
			t.Errorf("the caller's system prompt comes first: %#v", parts)
		}
	}
}

func TestGemini_ThinkingLevel(t *testing.T) {
	cases := []struct {
		model, effort, want string
	}{
		{"gemini-4-carbon", gollm.ReasoningEffortOff, "LOW"}, // cannot be switched off: LOW is the floor
		{"gemini-4-carbon", gollm.ReasoningEffortLow, "LOW"},
		{"gemini-4-neon", gollm.ReasoningEffortMedium, "MEDIUM"},
		{"gemini-4-hydrogen", gollm.ReasoningEffortHigh, "HIGH"},
		{"gemini-4-hydrogen", gollm.ReasoningEffortOn, "HIGH"},
		{"gemini-4-neon", "", ""},                          // no preference: the model's own default
		{"gemini-4-carbon", "", ""},                        // (Carbon MEDIUM; HIGH outran its output on analysis)
		{"gemini-2.5-pro", gollm.ReasoningEffortHigh, ""},  // takes a budget, not a level
		{"gemini-9-preview", gollm.ReasoningEffortLow, ""}, // uncatalogued: nothing guessed
	}
	for _, c := range cases {
		srv, cap := geminiServer(t, geminiStopReply)
		p := newTestProviderWithURL(srv.URL, c.model)
		if _, err := p.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}}, ReasoningEffort: c.effort}); err != nil {
			t.Fatalf("%s: %v", c.model, err)
		}
		tc, has := get(t, cap.body, "generationConfig").(map[string]interface{})["thinkingConfig"]
		if c.want == "" {
			if has {
				t.Errorf("%s/%q: thinkingConfig = %#v, want none", c.model, c.effort, tc)
			}
			continue
		}
		if get(t, tc, "thinkingLevel") != c.want {
			t.Errorf("%s/%q: thinkingLevel = %#v, want %s", c.model, c.effort, tc, c.want)
		}
	}
}

// An operator's LLM_REASONING_EFFORT still reaches a request that expresses
// no preference.
func TestGemini_ThinkingLevelHonoursTheDeploymentEffort(t *testing.T) {
	t.Setenv(gollm.ReasoningEffortEnvVar, "low")
	if got := geminiThinkingLevel("gemini-4-carbon", ""); got != "LOW" {
		t.Errorf("level = %q, want LOW from %s", got, gollm.ReasoningEffortEnvVar)
	}
	t.Setenv(gollm.ReasoningEffortEnvVar, "")
	if got := geminiThinkingLevel("gemini-4-carbon", ""); got != "" {
		t.Errorf("level = %q, want the model default", got)
	}
}

func TestGemini_ThoughtPartsAreNotTheAnswer(t *testing.T) {
	reply := `{"candidates":[{"content":{"parts":[{"text":"pondering","thought":true},{"text":"Hello "},{"text":"there","thoughtSignature":"S"}]},"finishReason":"MAX_TOKENS"}]}`
	srv, _ := geminiServer(t, reply)
	resp, err := newTestProviderWithURL(srv.URL, "gemini-4-neon").Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Content != "Hello there" {
		t.Errorf("content = %q, want the answer parts joined without the thought", resp.Content)
	}
	if resp.StopReason != "max_tokens" {
		t.Errorf("stop = %q, want max_tokens", resp.StopReason)
	}
}

func TestGemini_BlockedResponsesAreRefusals(t *testing.T) {
	for _, reply := range []string{
		`{"candidates":[{"content":{"parts":[]},"finishReason":"SAFETY"}],"usageMetadata":{"promptTokenCount":9}}`,
		`{"candidates":[{"finishReason":"PROHIBITED_CONTENT"}]}`,
		`{"promptFeedback":{"blockReason":"BLOCKLIST"},"usageMetadata":{"promptTokenCount":9}}`,
	} {
		srv, _ := geminiServer(t, reply)
		_, err := newTestProviderWithURL(srv.URL, "gemini-4-neon").Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}}})
		if !errors.Is(err, gollm.ErrModelRefused) {
			t.Errorf("reply %s: err = %v, want ErrModelRefused", reply, err)
		}
	}
}

func TestGemini_QuotaProjectHeaderFollowsTheAuthMethod(t *testing.T) {
	for _, withHeader := range []bool{true, false} {
		srv, cap := geminiServer(t, geminiStopReply)
		p := newTestProviderWithURL(srv.URL, "gemini-4-neon")
		p.useQuotaProjectHeader = withHeader
		if _, err := p.Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{{Role: "user", Content: "x"}}}); err != nil {
			t.Fatal(err)
		}
		got := cap.header.Get("X-Goog-User-Project")
		if withHeader && got != "test-project" {
			t.Errorf("ADC: X-Goog-User-Project = %q, want test-project", got)
		}
		if !withHeader && got != "" {
			t.Errorf("service-account key: X-Goog-User-Project = %q, want none", got)
		}
	}
}

func TestGemini_EmptyMessagesAreSkipped(t *testing.T) {
	srv, cap := geminiServer(t, geminiStopReply)
	if _, err := newTestProviderWithURL(srv.URL, "gemini-4-neon").Chat(context.Background(), gollm.ChatRequest{Messages: []gollm.Message{
		{Role: "user", Content: "hi"}, {Role: "assistant", Content: ""}, {Role: "user", Content: "again"},
	}}); err != nil {
		t.Fatal(err)
	}
	if n := len(get(t, cap.body, "contents").([]interface{})); n != 2 {
		t.Errorf("contents = %d, want the two non-empty messages", n)
	}
}

func TestVertexMeta_DeclaresToolsAndStructuredOutput(t *testing.T) {
	meta, ok := gollm.GetProviderMeta(providerName)
	if !ok || !meta.SupportsTools || !meta.SupportsStructuredOutput {
		t.Errorf("SupportsTools=%v SupportsStructuredOutput=%v, want both", meta.SupportsTools, meta.SupportsStructuredOutput)
	}
	for _, id := range []string{"gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"} {
		e, ok := meta.FindModel(id)
		if !ok || e.Wire != gollm.WireGoogleNative || !e.Reasoning || !e.AdaptiveThinking || e.Pricing.InputPerMillion == 0 {
			t.Errorf("%s: catalog row = %+v", id, e)
		}
	}
	if got := meta.MaxOutputTokensFor("gemini-4-carbon"); got != 65536 {
		t.Errorf("carbon output cap = %d, want 65536 (streamed)", got)
	}
}

func TestVertexNativeActions_GeminiWireOnly(t *testing.T) {
	cases := map[string]bool{
		"gemini-4-neon":                    true,
		"gemini-4-carbon":                  true,
		"gemini-2.5-pro":                   true,
		"gemini-9-preview":                 true, // uncatalogued, still the Gemini wire
		"claude-sonnet-4-6":                false,
		"meta/llama-3.3-70b-instruct-maas": false,
	}
	for model, want := range cases {
		if got := gollm.PrefersNativeActions(providerName, model); got != want {
			t.Errorf("PrefersNativeActions(vertex-ai, %q) = %v, want %v", model, got, want)
		}
	}
}

func TestGemini_StreamedReplyIsReassembled(t *testing.T) {
	sse := "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"thinking...\",\"thought\":true}]}}]}\r\n\r\n" +
		"data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"Hello \"}]}}],\"usageMetadata\":{\"promptTokenCount\":5}}\r\n\r\n" +
		"data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"world\"},{\"functionCall\":{\"name\":\"get_weather\",\"args\":{\"city\":\"Oslo\"}},\"thoughtSignature\":\"SIG\"}]}}]}\r\n\r\n" +
		"data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":10,\"candidatesTokenCount\":7,\"thoughtsTokenCount\":3}}\r\n\r\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("alt") != "sse" || !strings.HasSuffix(r.URL.Path, ":streamGenerateContent") {
			t.Errorf("url = %s, want the streamed endpoint with alt=sse", r.URL)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(sse))
	}))
	t.Cleanup(srv.Close)
	resp, err := newTestProviderWithURL(srv.URL, "gemini-4-carbon").Chat(context.Background(), gollm.ChatRequest{
		Messages: []gollm.Message{{Role: "user", Content: "x"}}, Tools: []gollm.ToolDefinition{testWeatherTool},
	})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Content != "Hello world" {
		t.Errorf("content = %q, want the text pieces joined without the thought", resp.Content)
	}
	if len(resp.ToolCalls) != 1 || resp.ToolCalls[0].Signature != "SIG" || resp.ToolCalls[0].Input["city"] != "Oslo" {
		t.Errorf("calls = %+v", resp.ToolCalls)
	}
	if resp.StopReason != "tool_use" {
		t.Errorf("stop = %q", resp.StopReason)
	}
	if want := (gollm.Usage{InputTokens: 10, OutputTokens: 10, ReasoningTokens: 3}); resp.Usage != want {
		t.Errorf("usage = %+v, want the last chunk's %+v", resp.Usage, want)
	}
}

func TestGemini_StreamForms(t *testing.T) {
	arr := `[{"candidates":[{"content":{"parts":[{"text":"a"}]}}]},{"candidates":[{"content":{"parts":[{"text":"b"}]},"finishReason":"MAX_TOKENS"}]}]`
	r, err := geminiStreamResponse([]byte(arr))
	if err != nil || len(r.Candidates) != 1 || len(r.Candidates[0].Content.Parts) != 2 || r.Candidates[0].FinishReason != "MAX_TOKENS" {
		t.Errorf("array form: %+v, %v", r, err)
	}
	if _, err := geminiStreamResponse([]byte("data: {\"candidates\":[]}\n\ndata: {\"error\":{\"code\":429,\"status\":\"RESOURCE_EXHAUSTED\",\"message\":\"quota\"}}\n\n")); err == nil || !strings.Contains(err.Error(), "RESOURCE_EXHAUSTED") {
		t.Errorf("an error chunk must fail the reply: %v", err)
	}
	r, err = geminiStreamResponse(nil)
	if err != nil || len(r.Candidates) != 0 {
		t.Errorf("empty body: %+v, %v", r, err)
	}
}
