//go:build integration

package vertexai

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// Live checks of the Gemini wire's tool, structured-output and thinking
// mapping. They run against INTEGRATION_TEST_VERTEX_TOOLS_MODEL (default
// gemini-4-hydrogen) on the global endpoint. Credentials: ADC, or a
// service-account key passed as JSON in
// INTEGRATION_TEST_VERTEX_CREDENTIALS_JSON (never a file in the repo).

func geminiToolsProvider(t *testing.T) (gollm.Provider, string) {
	t.Helper()
	projectID := vertexProject(t)
	model := os.Getenv("INTEGRATION_TEST_VERTEX_TOOLS_MODEL")
	if model == "" {
		model = "gemini-4-hydrogen"
	}
	location := os.Getenv("INTEGRATION_TEST_VERTEX_LOCATION")
	if location == "" {
		location = "global"
	}
	cfg := gollm.ProviderConfig{"project_id": projectID, "location": location, "model": model}
	if creds := os.Getenv("INTEGRATION_TEST_VERTEX_CREDENTIALS_JSON"); creds != "" {
		cfg["auth_method"] = "sa_key"
		cfg["credentials_json"] = creds
	}
	p, err := gollm.NewProvider("vertex-ai", cfg)
	if err != nil {
		t.Fatalf("NewProvider: %v", err)
	}
	return p, model
}

var weatherTool = gollm.ToolDefinition{
	Name:        "get_weather",
	Description: "Current weather for one city.",
	InputSchema: map[string]interface{}{
		"type": "object",
		"properties": map[string]interface{}{
			"city": map[string]interface{}{"type": "string", "description": "City name"},
		},
		"required":             []interface{}{"city"},
		"additionalProperties": false,
	},
}

func chatOK(t *testing.T, p gollm.Provider, req gollm.ChatRequest) *gollm.ChatResponse {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()
	resp, err := p.Chat(ctx, req)
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	t.Logf("stop=%s calls=%d usage=%+v content=%.120q", resp.StopReason, len(resp.ToolCalls), resp.Usage, resp.Content)
	return resp
}

// A full sequential round trip: the second request replays the call with
// its thought signature, which Gemini 3+ rejects with a 400 when missing.
func TestIntegration_GeminiTools_RoundTrip(t *testing.T) {
	p, model := geminiToolsProvider(t)
	msgs := []gollm.Message{{Role: "user", Content: "What is the weather in Paris right now? Use the tool."}}
	req := gollm.ChatRequest{Model: model, SystemPrompt: "Answer briefly.", Messages: msgs, Tools: []gollm.ToolDefinition{weatherTool}, MaxTokens: 4096}
	resp := chatOK(t, p, req)
	if len(resp.ToolCalls) == 0 || resp.StopReason != "tool_use" {
		t.Fatalf("expected a tool call, got stop=%q calls=%d", resp.StopReason, len(resp.ToolCalls))
	}
	call := resp.ToolCalls[0]
	if call.Name != "get_weather" || !strings.Contains(strings.ToLower(call.Input["city"].(string)), "paris") {
		t.Fatalf("unexpected call: %+v", call)
	}
	if call.Signature == "" {
		t.Errorf("Gemini 3+ attaches a thought signature to the first call; got none")
	}
	req.Messages = append(req.Messages,
		gollm.Message{Role: "assistant", Content: resp.Content, ToolCalls: resp.ToolCalls},
		gollm.Message{Role: "user", ToolResults: []gollm.ToolResult{{CallID: call.ID, Content: `{"temperature_c": 17, "sky": "overcast"}`}}},
	)
	final := chatOK(t, p, req)
	if !strings.Contains(final.Content, "17") {
		t.Errorf("answer should use the tool result (17): %q", final.Content)
	}
}

// Parallel calls: every result goes back in one content, in call order.
func TestIntegration_GeminiTools_Parallel(t *testing.T) {
	p, model := geminiToolsProvider(t)
	req := gollm.ChatRequest{Model: model, Messages: []gollm.Message{{Role: "user",
		Content: "Get the weather for Paris and for Oslo, calling the tool for both cities at once, then compare them."}},
		Tools: []gollm.ToolDefinition{weatherTool}, MaxTokens: 4096}
	resp := chatOK(t, p, req)
	if len(resp.ToolCalls) == 0 {
		t.Fatalf("expected tool calls")
	}
	results := make([]gollm.ToolResult, 0, len(resp.ToolCalls))
	// Answer in reverse order: the provider must restore call order.
	for i := len(resp.ToolCalls) - 1; i >= 0; i-- {
		c := resp.ToolCalls[i]
		temp := "21"
		if strings.Contains(strings.ToLower(c.Input["city"].(string)), "oslo") {
			temp = "-4"
		}
		results = append(results, gollm.ToolResult{CallID: c.ID, Content: `{"temperature_c": ` + temp + `}`})
	}
	req.Messages = append(req.Messages,
		gollm.Message{Role: "assistant", Content: resp.Content, ToolCalls: resp.ToolCalls},
		gollm.Message{Role: "user", ToolResults: results})
	for round := 0; round < 3; round++ {
		next := chatOK(t, p, req)
		if len(next.ToolCalls) == 0 {
			if !strings.Contains(next.Content, "21") && !strings.Contains(next.Content, "-4") {
				t.Errorf("answer should use the results: %q", next.Content)
			}
			return
		}
		// The model asked for the second city on its own turn: answer it.
		res := make([]gollm.ToolResult, 0, len(next.ToolCalls))
		for _, c := range next.ToolCalls {
			res = append(res, gollm.ToolResult{CallID: c.ID, Content: `{"temperature_c": -4}`})
		}
		req.Messages = append(req.Messages,
			gollm.Message{Role: "assistant", Content: next.Content, ToolCalls: next.ToolCalls},
			gollm.Message{Role: "user", ToolResults: res})
	}
	t.Fatalf("no final answer after 3 rounds")
}

// An error result and a forced choice of one named tool.
func TestIntegration_GeminiTools_ForcedChoiceAndError(t *testing.T) {
	p, model := geminiToolsProvider(t)
	req := gollm.ChatRequest{Model: model, Messages: []gollm.Message{{Role: "user", Content: "Hello there."}},
		Tools: []gollm.ToolDefinition{weatherTool}, ToolChoice: "get_weather", MaxTokens: 4096}
	resp := chatOK(t, p, req)
	if len(resp.ToolCalls) == 0 || resp.ToolCalls[0].Name != "get_weather" {
		t.Fatalf("a forced tool choice must produce a get_weather call, got %+v", resp.ToolCalls)
	}
	req.ToolChoice = ""
	req.Messages = append(req.Messages,
		gollm.Message{Role: "assistant", ToolCalls: resp.ToolCalls},
		gollm.Message{Role: "user", ToolResults: []gollm.ToolResult{{CallID: resp.ToolCalls[0].ID, Content: "weather service unavailable", IsError: true}}})
	chatOK(t, p, req)

	none := chatOK(t, p, gollm.ChatRequest{Model: model, Messages: []gollm.Message{{Role: "user", Content: "Weather in Rome?"}},
		Tools: []gollm.ToolDefinition{weatherTool}, ToolChoice: "none", MaxTokens: 2048})
	if len(none.ToolCalls) != 0 {
		t.Errorf("tool choice none must not call a tool")
	}
}

// An image inside a function response (Gemini 3 and later).
func TestIntegration_GeminiTools_ImageResult(t *testing.T) {
	p, model := geminiToolsProvider(t)
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for x := 0; x < 64; x++ {
		for y := 0; y < 64; y++ {
			img.Set(x, y, color.RGBA{R: 220, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	shot := gollm.ToolDefinition{Name: "take_screenshot", Description: "Screenshot of the current page.",
		InputSchema: map[string]interface{}{"type": "object", "properties": map[string]interface{}{}}}
	req := gollm.ChatRequest{Model: model, Messages: []gollm.Message{{Role: "user", Content: "Take a screenshot and tell me its main colour in one word."}},
		Tools: []gollm.ToolDefinition{shot}, ToolChoice: "take_screenshot", MaxTokens: 4096}
	resp := chatOK(t, p, req)
	if len(resp.ToolCalls) == 0 {
		t.Fatalf("expected a call")
	}
	req.ToolChoice = ""
	req.Messages = append(req.Messages,
		gollm.Message{Role: "assistant", ToolCalls: resp.ToolCalls},
		gollm.Message{Role: "user", ToolResults: []gollm.ToolResult{{CallID: resp.ToolCalls[0].ID, Content: "Screenshot attached.",
			Images: []gollm.Image{{MediaType: "image/png", Data: buf.Bytes()}}}}})
	final := chatOK(t, p, req)
	if !strings.Contains(strings.ToLower(final.Content), "red") {
		t.Errorf("the model should see the red image: %q", final.Content)
	}
}

// Structured output, including an open-ended map, and every thinking level.
func TestIntegration_GeminiStructuredAndThinking(t *testing.T) {
	p, model := geminiToolsProvider(t)
	schema := map[string]interface{}{
		"type": "object",
		"properties": map[string]interface{}{
			"title":  map[string]interface{}{"type": "string"},
			"scores": map[string]interface{}{"type": "object", "additionalProperties": map[string]interface{}{"type": "number"}},
			"tags":   map[string]interface{}{"type": "array", "items": map[string]interface{}{"type": "string"}},
		},
		"required": []interface{}{"title", "scores", "tags"},
	}
	resp := chatOK(t, p, gollm.ChatRequest{Model: model, MaxTokens: 4096,
		Messages:       []gollm.Message{{Role: "user", Content: "Rate three fruits from 0 to 10 for sweetness; title the list."}},
		ResponseFormat: &gollm.ResponseFormat{Name: "fruit_scores", Schema: schema}})
	var out struct {
		Title  string             `json:"title"`
		Scores map[string]float64 `json:"scores"`
		Tags   []string           `json:"tags"`
	}
	if err := json.Unmarshal([]byte(resp.Content), &out); err != nil || out.Title == "" || len(out.Scores) == 0 {
		t.Fatalf("structured output did not hold: err=%v content=%q", err, resp.Content)
	}
	for _, effort := range []string{gollm.ReasoningEffortOff, gollm.ReasoningEffortLow, gollm.ReasoningEffortMedium, gollm.ReasoningEffortHigh, ""} {
		r := chatOK(t, p, gollm.ChatRequest{Model: model, MaxTokens: 2048, ReasoningEffort: effort,
			Messages: []gollm.Message{{Role: "user", Content: "Reply with the single word OK."}}})
		if !strings.Contains(r.Content, "OK") {
			t.Errorf("effort %q: unexpected reply %q", effort, r.Content)
		}
	}
}
