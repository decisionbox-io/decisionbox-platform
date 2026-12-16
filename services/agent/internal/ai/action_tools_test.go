package ai

import (
	"context"
	"encoding/json"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

func registerActionsProvider(t *testing.T, name string, native bool) {
	t.Helper()
	meta := gollm.ProviderMeta{ID: name, Name: name, SupportsTools: true,
		Models: []gollm.ModelEntry{{ID: "m", Wire: gollm.WireOpenAICompat, MaxOutputTokens: 8000}}}
	if native {
		meta.NativeActions = func(string) bool { return true }
	}
	gollm.RegisterWithMeta(name, func(_ gollm.ProviderConfig) (gollm.Provider, error) { return nil, nil }, meta)
}

// A model that prefers native actions is offered them as tools, must call
// one, and gets the call back as the JSON action text the loop parses.
func TestCreateActionMessage_FoldsTheCallIntoTheJSONAction(t *testing.T) {
	registerActionsProvider(t, "test-native-actions", true)
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		StopReason: "tool_use",
		ToolCalls: []gollm.ToolCall{
			{ID: "c1", Name: "query_data", Input: map[string]interface{}{"rationale": "churn by region", "datasource_id": "wh", "query": "SELECT 1"}},
			{ID: "c2", Name: "query_data", Input: map[string]interface{}{"query": "SELECT 2"}},
		},
	}
	c, _ := New(provider, "m")
	c.SetProvenance("p", "r", "test-native-actions")
	tools := explorationActionTools(false, actionMenuSource{multi: true})

	resp, err := c.CreateActionMessage(context.Background(), []gollm.Message{{Role: "user", Content: "go"}}, "sys", 1000, tools)
	if err != nil {
		t.Fatal(err)
	}
	req := provider.Calls[0].Request
	if len(req.Tools) != len(tools) || req.ToolChoice != "any" {
		t.Errorf("tools=%d choice=%q, want the action tools with a forced call", len(req.Tools), req.ToolChoice)
	}
	if len(resp.ToolCalls) != 0 {
		t.Errorf("the call must be folded, not left for the caller: %+v", resp.ToolCalls)
	}
	action, err := ParseAction(resp.Content, nil)
	if err != nil {
		t.Fatalf("folded content %q does not parse: %v", resp.Content, err)
	}
	if action.Action != "query_data" || action.Query != "SELECT 1" || action.Datasource != "wh" || action.Thinking != "churn by region" {
		t.Errorf("action = %+v, want the first call", action)
	}
}

// Everywhere else the request is the plain one it always was.
func TestCreateActionMessage_PlainWhenTheModelDoesNotPreferTools(t *testing.T) {
	registerActionsProvider(t, "test-text-actions", false)
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{Content: `{"query":"SELECT 1"}`}
	c, _ := New(provider, "m")
	c.SetProvenance("p", "r", "test-text-actions")
	resp, err := c.CreateActionMessage(context.Background(), []gollm.Message{{Role: "user", Content: "go"}}, "sys", 1000,
		explorationActionTools(false, actionMenuSource{}))
	if err != nil {
		t.Fatal(err)
	}
	if req := provider.Calls[0].Request; len(req.Tools) != 0 || req.ToolChoice != "" {
		t.Errorf("tools=%d choice=%q, want a plain request", len(req.Tools), req.ToolChoice)
	}
	if resp.Content != `{"query":"SELECT 1"}` {
		t.Errorf("content = %q", resp.Content)
	}
}

// Every action tool, called with arguments, folds into text ParseAction
// dispatches to that action: the tool parameters and the JSON keys are one
// contract.
func TestExplorationActionTools_FoldIntoTheirActions(t *testing.T) {
	src := actionMenuSource{multi: true, web: true}
	args := map[string]map[string]interface{}{
		"query_data":       {"rationale": "r", "datasource_id": "wh", "query": "SELECT 1"},
		"lookup_schema":    {"rationale": "r", "datasource_id": "wh", "lookup_schema": []interface{}{"dbx.t"}},
		"search_tables":    {"rationale": "r", "search_tables": "churn"},
		"get_correlations": {"rationale": "r", "get_correlations": map[string]interface{}{"a": "default", "b": "wh"}},
		"web_search":       {"rationale": "r", "web_search": "inflation 2026"},
		"web_fetch":        {"rationale": "r", "web_fetch": "https://example.com"},
		"done":             {"summary": "finished"},
	}
	want := map[string]string{
		"query_data": "query_data", "lookup_schema": "lookup_schema", "search_tables": "search_tables",
		"get_correlations": "get_correlations", "web_search": ActionWebSearch, "web_fetch": ActionWebFetch, "done": "complete",
	}
	tools := explorationActionTools(true, src)
	if len(tools) != len(args) {
		t.Fatalf("tools = %d, want %d", len(tools), len(args))
	}
	for _, tool := range tools {
		in, ok := args[tool.Name]
		if !ok {
			t.Fatalf("unexpected tool %q", tool.Name)
		}
		props := tool.InputSchema["properties"].(map[string]interface{})
		for k := range in {
			if _, ok := props[k]; !ok {
				t.Errorf("%s: argument %q is not a declared parameter", tool.Name, k)
			}
		}
		resp := &gollm.ChatResponse{ToolCalls: []gollm.ToolCall{{Name: tool.Name, Input: in}}}
		foldActionCall(resp)
		action, err := ParseAction(resp.Content, nil)
		if err != nil {
			t.Errorf("%s: folded %q does not parse: %v", tool.Name, resp.Content, err)
			continue
		}
		if action.Action != want[tool.Name] {
			t.Errorf("%s: action = %q, want %q", tool.Name, action.Action, want[tool.Name])
		}
	}
}

// The tool set follows the same switches as the text menu.
func TestExplorationActionTools_FollowTheMenu(t *testing.T) {
	names := func(tools []gollm.ToolDefinition) map[string]bool {
		m := map[string]bool{}
		for _, t := range tools {
			m[t.Name] = true
		}
		return m
	}
	single := names(explorationActionTools(false, actionMenuSource{}))
	if !single["query_data"] || !single["lookup_schema"] || !single["search_tables"] || !single["done"] || single["get_correlations"] || single["web_search"] {
		t.Errorf("single SQL source: %v", single)
	}
	cube := names(explorationActionTools(false, actionMenuSource{cube: true, nonSQL: "Hypercube request"}))
	if cube["lookup_schema"] {
		t.Errorf("a cube has no tables to look up: %v", cube)
	}
	// datasource_id only where there is more than one datasource.
	for _, tl := range explorationActionTools(false, actionMenuSource{}) {
		if _, has := tl.InputSchema["properties"].(map[string]interface{})["datasource_id"]; has {
			t.Errorf("%s offers datasource_id on a single-datasource run", tl.Name)
		}
	}
	// The schemas are JSON-encodable as sent.
	if _, err := json.Marshal(explorationActionTools(true, actionMenuSource{multi: true, web: true})); err != nil {
		t.Fatal(err)
	}
}
