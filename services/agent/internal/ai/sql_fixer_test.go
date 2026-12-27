package ai

import (
	"context"
	"fmt"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/queryexec"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

func TestExtractFixedSQL_CodeBlock(t *testing.T) {
	resp := &gollm.ChatResponse{
		Content: "Here's the fix:\n```sql\nSELECT * FROM `dataset.table` WHERE app_id = 'test'\n```\nThis should work.",
	}

	sql, err := extractFixedSQL(resp, "")
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if sql != "SELECT * FROM `dataset.table` WHERE app_id = 'test'" {
		t.Errorf("sql = %q", sql)
	}
}

func TestExtractFixedSQL_GenericBlock(t *testing.T) {
	resp := &gollm.ChatResponse{
		Content: "```\nSELECT count(*) FROM `ds.t`\n```",
	}

	sql, err := extractFixedSQL(resp, "")
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if sql != "SELECT count(*) FROM `ds.t`" {
		t.Errorf("sql = %q", sql)
	}
}

func TestExtractFixedSQL_RawSQL(t *testing.T) {
	resp := &gollm.ChatResponse{
		Content: "SELECT user_id FROM `ds.sessions` WHERE app_id = 'test'",
	}

	sql, err := extractFixedSQL(resp, "")
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if sql == "" {
		t.Error("should extract raw SQL")
	}
}

func TestExtractFixedSQL_NotSQL(t *testing.T) {
	resp := &gollm.ChatResponse{
		Content: "I cannot fix this query because the table doesn't exist.",
	}

	_, err := extractFixedSQL(resp, "")
	if err == nil {
		t.Error("should return error for non-SQL response")
	}
}

func TestExtractFixedSQL_EmptyResponse(t *testing.T) {
	resp := &gollm.ChatResponse{Content: ""}
	_, err := extractFixedSQL(resp, "")
	if err == nil {
		t.Error("should return error for empty response")
	}

	_, err = extractFixedSQL(nil, "")
	if err == nil {
		t.Error("should return error for nil response")
	}
}

func TestExtractCodeBlock(t *testing.T) {
	tests := []struct {
		name     string
		text     string
		language string
		want     string
	}{
		{
			name:     "sql block",
			text:     "```sql\nSELECT 1\n```",
			language: "sql",
			want:     "SELECT 1\n",
		},
		{
			name:     "generic block",
			text:     "```\nSELECT 1\n```",
			language: "",
			want:     "SELECT 1\n",
		},
		{
			name:     "no block",
			text:     "just text",
			language: "sql",
			want:     "",
		},
		{
			name:     "unclosed block",
			text:     "```sql\nSELECT 1",
			language: "sql",
			want:     "",
		},
		{
			name:     "generic finds json block and strips tag",
			text:     "```json\n{\"fixed_sql\": \"SELECT 1\"}\n```",
			language: "",
			want:     "{\"fixed_sql\": \"SELECT 1\"}\n",
		},
		{
			name:     "generic finds sql block and strips tag",
			text:     "```sql\nSELECT 1\n```",
			language: "",
			want:     "SELECT 1\n",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := extractCodeBlock(tt.text, tt.language)
			if got != tt.want {
				t.Errorf("got %q, want %q", got, tt.want)
			}
		})
	}
}

func TestExtractFixedSQL_JSONResponse(t *testing.T) {
	// LLM returns JSON with fixed_sql field (matches sql_fix.md output format)
	resp := &gollm.ChatResponse{
		Content: `{"action": "sql_fixed", "fixed_sql": "SELECT COUNT(*) AS count FROM ` + "`ds.sessions`" + `", "changes_made": ["qualified table"], "reasoning": "added dataset", "confidence": 95}`,
	}

	sql, err := extractFixedSQL(resp, "")
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if sql != "SELECT COUNT(*) AS count FROM `ds.sessions`" {
		t.Errorf("sql = %q", sql)
	}
}

func TestExtractFixedSQL_JSONInCodeBlock(t *testing.T) {
	// LLM wraps JSON in ```json code block
	resp := &gollm.ChatResponse{
		Content: "```json\n{\"action\": \"sql_fixed\", \"fixed_sql\": \"SELECT 1 FROM `ds.t`\"}\n```",
	}

	sql, err := extractFixedSQL(resp, "")
	if err != nil {
		t.Fatalf("error: %v", err)
	}
	if sql != "SELECT 1 FROM `ds.t`" {
		t.Errorf("sql = %q", sql)
	}
}

func TestExtractSQLFromJSON(t *testing.T) {
	tests := []struct {
		name string
		text string
		want string
	}{
		{
			name: "valid json with fixed_sql",
			text: `{"fixed_sql": "SELECT 1"}`,
			want: "SELECT 1",
		},
		{
			name: "not json",
			text: "SELECT 1",
			want: "",
		},
		{
			name: "json without fixed_sql",
			text: `{"action": "error"}`,
			want: "",
		},
		{
			name: "empty fixed_sql",
			text: `{"fixed_sql": ""}`,
			want: "",
		},
		{
			name: "fixed_sql without SELECT",
			text: `{"fixed_sql": "DROP TABLE users"}`,
			want: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := extractSQLFromJSON(tt.text, "")
			if got != tt.want {
				t.Errorf("got %q, want %q", got, tt.want)
			}
		})
	}
}

func TestNewSQLFixer(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	client, _ := New(provider, "test-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix this {{ORIGINAL_SQL}} query. Error: {{ERROR_MESSAGE}}",
		Dataset:      "test_dataset",
		Filter:       "WHERE app_id = 'test'",
	})

	if fixer == nil {
		t.Fatal("fixer should not be nil")
	}
	if fixer.dataset != "test_dataset" {
		t.Errorf("dataset = %q", fixer.dataset)
	}
	if fixer.filter != "WHERE app_id = 'test'" {
		t.Errorf("filter = %q", fixer.filter)
	}
}

func TestSQLFixer_FixSQL_Success(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content:    "```sql\nSELECT COUNT(*) FROM `test_dataset.sessions` WHERE app_id = 'test'\n```",
		Model:      "mock-model",
		StopReason: "end_turn",
		Usage:      gollm.Usage{InputTokens: 100, OutputTokens: 50},
	}

	client, _ := New(provider, "mock-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix this {{ORIGINAL_SQL}} query. Error: {{ERROR_MESSAGE}}",
		Dataset:      "test_dataset",
		Filter:       "",
	})

	fix, err := fixer.FixSQL(context.Background(), "SELECT BAD FROM sessions", "column BAD not found", 0, queryexec.FixOpts{})
	if err != nil {
		t.Fatalf("FixSQL error: %v", err)
	}
	if fix.FixedSQL == "" {
		t.Error("fixed query should not be empty")
	}
	if fix.FixedSQL != "SELECT COUNT(*) FROM `test_dataset.sessions` WHERE app_id = 'test'" {
		t.Errorf("fixed = %q", fix.FixedSQL)
	}
	if fix.Prompt == "" {
		t.Error("Prompt should be populated for fix-history recording")
	}
	if !strings.Contains(fix.Prompt, "[system]") || !strings.Contains(fix.Prompt, "[user]") {
		t.Errorf("Prompt should carry the rendered system+user dialog, got: %q", fix.Prompt)
	}
	if fix.Response != "```sql\nSELECT COUNT(*) FROM `test_dataset.sessions` WHERE app_id = 'test'\n```" {
		t.Errorf("Response should be the raw LLM body, got: %q", fix.Response)
	}
	if fix.InputTokens != 100 || fix.OutputTokens != 50 {
		t.Errorf("token usage not propagated: in=%d out=%d", fix.InputTokens, fix.OutputTokens)
	}
}

func TestSQLFixer_FixSQL_RecordsLLMErrorContext(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.Error = fmt.Errorf("LLM unavailable")
	client, _ := New(provider, "mock-model")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}",
		Dataset:      "ds",
	})

	res, err := fixer.FixSQL(context.Background(), "SELECT 1", "boom", 0, queryexec.FixOpts{})
	if err == nil {
		t.Fatal("expected error from LLM")
	}
	if res.Prompt == "" {
		t.Error("prompt should be populated even when the LLM call errors so the recorded FixAttempt is not blank")
	}
	if res.FixedSQL != "" {
		t.Error("FixedSQL must remain empty when the LLM call errors")
	}
}

func TestSQLFixer_FixSQL_UsesCatalogMaxOutputTokens(t *testing.T) {
	// Provider with a catalog entry that declares a non-default
	// MaxOutputTokens — when the fixer sends its request it must pick
	// up the per-model cap, not the historical hard-coded value. The
	// provider name is unique so we don't collide with built-in
	// registrations.
	const providerName = "test-fixer-max-tokens"
	const modelID = "test-model-x"

	gollm.RegisterWithMeta(providerName, func(_ gollm.ProviderConfig) (gollm.Provider, error) {
		return nil, fmt.Errorf("not used")
	}, gollm.ProviderMeta{
		ID:   providerName,
		Name: "fixer max tokens test",
		Models: []gollm.ModelEntry{
			{ID: modelID, Wire: gollm.WireAnthropic, MaxOutputTokens: 13579},
		},
	})

	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "```sql\nSELECT 1\n```",
		Usage:   gollm.Usage{InputTokens: 5, OutputTokens: 3},
	}
	client, _ := New(provider, modelID)
	client.SetProvenance("p1", "r1", providerName)

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}",
		Dataset:      "ds",
	})

	if _, err := fixer.FixSQL(context.Background(), "SELECT BAD", "broken", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}

	if len(provider.Calls) != 1 {
		t.Fatalf("provider.Calls = %d, want 1", len(provider.Calls))
	}
	gotMax := provider.Calls[0].Request.MaxTokens
	if gotMax != 13579 {
		t.Errorf("MaxTokens passed to the LLM = %d, want 13579 (the catalog cap for %s/%s)", gotMax, providerName, modelID)
	}
}

// newBudgetFixer builds a SQL fixer over a mock provider whose unregistered
// model resolves to the 64K default catalog cap — the exact shape that 400'd on
// a 32K/8K deployment before this fix.
func newBudgetFixer(window, outputCap int) (*SQLFixer, *testutil.MockLLMProvider) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "```sql\nSELECT 1\n```",
		Usage:   gollm.Usage{InputTokens: 5, OutputTokens: 3},
	}
	client, _ := New(provider, "uncatalogued-model")
	client.SetProvenance("p1", "r1", "uncatalogued-provider")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}",
		Dataset:      "ds",
		Window:       window,
		OutputCap:    outputCap,
	})
	return fixer, provider
}

// TestSQLFixer_BudgetsToResolvedOutputCap is the #347-class fix: an uncatalogued
// model resolves to the 64K default cap, but with a resolved window/output cap
// the fix request is bounded to the real cap (8192) so a 32K/8K deployment does
// not reject it with a hard 400 (observed on qwen3.5-27b via vLLM/LiteLLM).
func TestSQLFixer_BudgetsToResolvedOutputCap(t *testing.T) {
	fixer, provider := newBudgetFixer(32768, 8192)
	if _, err := fixer.FixSQL(context.Background(), "SELECT BAD", "broken", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	got := provider.Calls[0].Request.MaxTokens
	if got != 8192 {
		t.Errorf("fix max_tokens = %d, want 8192 (resolved output cap, not the 64K default)", got)
	}
}

// TestSQLFixer_BudgetsDownOnTinyWindow: when even the output cap doesn't fit the
// window, the request is budgeted down but never below the floor.
func TestSQLFixer_BudgetsDownOnTinyWindow(t *testing.T) {
	fixer, provider := newBudgetFixer(2000, 8192)
	if _, err := fixer.FixSQL(context.Background(), "SELECT BAD", "broken", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	got := provider.Calls[0].Request.MaxTokens
	if got >= 8192 {
		t.Errorf("fix max_tokens = %d, expected budgeted below the 8192 cap on a 2000-token window", got)
	}
	if got < sqlFixMinOutputTokens {
		t.Errorf("fix max_tokens = %d dropped below the floor %d", got, sqlFixMinOutputTokens)
	}
}

// TestSQLFixer_BigModelUnchanged is the no-op proof: a wide-window model keeps
// the full catalog cap, because the tiny fix prompt leaves the whole cap free.
func TestSQLFixer_BigModelUnchanged(t *testing.T) {
	fixer, provider := newBudgetFixer(200000, 64000)
	if _, err := fixer.FixSQL(context.Background(), "SELECT BAD", "broken", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	got := provider.Calls[0].Request.MaxTokens
	if got != 64000 {
		t.Errorf("fix max_tokens = %d, want 64000 unchanged for a wide-window model", got)
	}
}

func TestSQLFixer_FixSQL_FallsBackToDefaultWhenProviderUnregistered(t *testing.T) {
	// Unknown provider name — GetMaxOutputTokens must fall back to the
	// global default (64K, #338), so the fixer never sends a 0 max_tokens
	// (some providers reject 0 outright; Ollama interprets it as
	// "unlimited" which can hang).
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "```sql\nSELECT 1\n```",
		Usage:   gollm.Usage{InputTokens: 5, OutputTokens: 3},
	}
	client, _ := New(provider, "totally-unknown-model")
	client.SetProvenance("p1", "r1", "totally-unknown-provider")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}",
		Dataset:      "ds",
	})

	if _, err := fixer.FixSQL(context.Background(), "SELECT BAD", "broken", 0, queryexec.FixOpts{}); err != nil {
		t.Fatalf("FixSQL: %v", err)
	}

	gotMax := provider.Calls[0].Request.MaxTokens
	if gotMax != 64000 {
		t.Errorf("MaxTokens for unknown provider = %d, want 64000 (global default)", gotMax)
	}
}

func TestSQLFixer_FixSQL_RecordsExtractErrorContext(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "I cannot fix this query.",
		Usage:   gollm.Usage{InputTokens: 3, OutputTokens: 2},
	}
	client, _ := New(provider, "mock-model")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}",
		Dataset:      "ds",
	})

	res, err := fixer.FixSQL(context.Background(), "SELECT 1", "boom", 0, queryexec.FixOpts{})
	if err == nil {
		t.Fatal("expected extraction error")
	}
	if res.Response != "I cannot fix this query." {
		t.Errorf("Response should still be populated on extraction failure, got %q", res.Response)
	}
	if res.InputTokens != 3 || res.OutputTokens != 2 {
		t.Errorf("token usage should propagate even when extraction fails: in=%d out=%d", res.InputTokens, res.OutputTokens)
	}
}

func TestSQLFixer_FixSQL_LLMError(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.Error = fmt.Errorf("LLM unavailable")

	client, _ := New(provider, "mock-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix query",
		Dataset:      "ds",
	})

	_, err := fixer.FixSQL(context.Background(), "SELECT 1", "error", 0, queryexec.FixOpts{})
	if err == nil {
		t.Error("should return error when LLM fails")
	}
}

func TestSQLFixer_FixSQL_NotSQLResponse(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content:    "I cannot fix this query because the table doesn't exist.",
		Model:      "mock-model",
		StopReason: "end_turn",
		Usage:      gollm.Usage{InputTokens: 100, OutputTokens: 50},
	}

	client, _ := New(provider, "mock-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix query",
		Dataset:      "ds",
	})

	_, err := fixer.FixSQL(context.Background(), "SELECT 1", "error", 0, queryexec.FixOpts{})
	if err == nil {
		t.Error("should return error when response is not SQL")
	}
}

func TestSQLFixer_SetSchemaContext(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	client, _ := New(provider, "mock-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{SCHEMA_INFO}}",
	})

	fixer.SetSchemaContext(`{"sessions": {"columns": ["user_id"]}}`)

	if fixer.schemaCtx != `{"sessions": {"columns": ["user_id"]}}` {
		t.Errorf("schemaCtx = %q", fixer.schemaCtx)
	}
}

func TestSQLFixer_FixSQL_VerificationContextSectionKept(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "SELECT COUNT(*) AS count FROM `ds.t`",
		Model:   "mock-model",
		Usage:   gollm.Usage{InputTokens: 1, OutputTokens: 1},
	}
	client, _ := New(provider, "mock-model")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}{{#VERIFICATION_CONTEXT}}\nEVIDENCE_BLOCK\n{{VERIFICATION_CONTEXT}}\n/EVIDENCE_BLOCK{{/VERIFICATION_CONTEXT}}",
	})

	_, err := fixer.FixSQL(
		context.Background(),
		"SELECT bad FROM t",
		"col not found",
		0,
		queryexec.FixOpts{VerificationContext: "Step 7: SELECT real_col FROM t"},
	)
	if err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	if len(provider.Calls) == 0 {
		t.Fatal("LLM should have been called")
	}
	systemPrompt := provider.Calls[len(provider.Calls)-1].Request.SystemPrompt
	if !strings.Contains(systemPrompt, "EVIDENCE_BLOCK") {
		t.Errorf("verification-context section should be kept when opts.VerificationContext is non-empty, got prompt:\n%s", systemPrompt)
	}
	if !strings.Contains(systemPrompt, "Step 7: SELECT real_col FROM t") {
		t.Errorf("VerificationContext value should be substituted, got:\n%s", systemPrompt)
	}
	if strings.Contains(systemPrompt, "{{#VERIFICATION_CONTEXT}}") || strings.Contains(systemPrompt, "{{/VERIFICATION_CONTEXT}}") {
		t.Errorf("section markers should be stripped, got:\n%s", systemPrompt)
	}
}

func TestSQLFixer_FixSQL_VerificationContextSectionStrippedWhenEmpty(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: "SELECT COUNT(*) AS count FROM `ds.t`",
		Model:   "mock-model",
		Usage:   gollm.Usage{InputTokens: 1, OutputTokens: 1},
	}
	client, _ := New(provider, "mock-model")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}}{{#VERIFICATION_CONTEXT}}\nEVIDENCE_BLOCK\n{{VERIFICATION_CONTEXT}}\n/EVIDENCE_BLOCK{{/VERIFICATION_CONTEXT}}",
	})

	_, err := fixer.FixSQL(
		context.Background(),
		"SELECT bad FROM t",
		"col not found",
		0,
		queryexec.FixOpts{}, // empty
	)
	if err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	systemPrompt := provider.Calls[len(provider.Calls)-1].Request.SystemPrompt
	if strings.Contains(systemPrompt, "EVIDENCE_BLOCK") {
		t.Errorf("verification-context section should be removed when opts.VerificationContext is empty, got:\n%s", systemPrompt)
	}
	if strings.Contains(systemPrompt, "{{#VERIFICATION_CONTEXT}}") || strings.Contains(systemPrompt, "{{/VERIFICATION_CONTEXT}}") {
		t.Errorf("section markers should be stripped, got:\n%s", systemPrompt)
	}
}

func TestApplySection(t *testing.T) {
	tests := []struct {
		name     string
		template string
		value    string
		want     string
	}{
		{
			name:     "kept when value non-empty",
			template: "before {{#X}}inner{{/X}} after",
			value:    "v",
			want:     "before inner after",
		},
		{
			name:     "removed when value empty",
			template: "before {{#X}}inner{{/X}} after",
			value:    "",
			want:     "before  after",
		},
		{
			name:     "removed when value whitespace only",
			template: "before {{#X}}inner{{/X}} after",
			value:    "   \n  ",
			want:     "before  after",
		},
		{
			name:     "multiple occurrences kept",
			template: "{{#X}}A{{/X}} mid {{#X}}B{{/X}}",
			value:    "v",
			want:     "A mid B",
		},
		{
			name:     "multiple occurrences removed",
			template: "{{#X}}A{{/X}} mid {{#X}}B{{/X}}",
			value:    "",
			want:     " mid ",
		},
		{
			name:     "no markers — unchanged",
			template: "no markers here",
			value:    "v",
			want:     "no markers here",
		},
		{
			name:     "unterminated open marker — leaves rest of template alone",
			template: "before {{#X}}inner without close",
			value:    "v",
			want:     "before {{#X}}inner without close",
		},
		{
			name:     "different-named section unaffected",
			template: "{{#Y}}keep{{/Y}} {{#X}}remove{{/X}}",
			value:    "",
			want:     "{{#Y}}keep{{/Y}} ",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := applySection(tt.template, "X", tt.value)
			if got != tt.want {
				t.Errorf("applySection(template=%q, name=%q, value=%q) = %q, want %q", tt.template, "X", tt.value, got, tt.want)
			}
		})
	}
}

func TestSQLFixer_FixSQL_TemplateSubstitution(t *testing.T) {
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content:    "SELECT 1 FROM `ds.table`",
		Model:      "mock-model",
		StopReason: "end_turn",
		Usage:      gollm.Usage{InputTokens: 100, OutputTokens: 50},
	}

	client, _ := New(provider, "mock-model")

	fixer := NewSQLFixer(SQLFixerOptions{
		Client:       client,
		SQLFixPrompt: "Fix {{ORIGINAL_SQL}} error {{ERROR_MESSAGE}} dataset {{DATASET}} filter {{FILTER}} schema {{SCHEMA_INFO}}",
		Dataset:      "my_dataset",
		Filter:       "WHERE app_id = 'x'",
	})
	fixer.SetSchemaContext("schema_info_here")

	fix, err := fixer.FixSQL(context.Background(), "BAD SQL", "syntax error", 0, queryexec.FixOpts{})
	if err != nil {
		t.Fatalf("FixSQL error: %v", err)
	}
	if fix.FixedSQL == "" {
		t.Error("should return fixed SQL")
	}

	// Verify the system prompt was properly substituted by checking the call was made
	if len(provider.Calls) != 1 {
		t.Fatalf("provider should be called once, got %d", len(provider.Calls))
	}
}

// A source whose language is text but not SQL (here a made-up one) has
// no SELECT for the extractor to recognise. The corrected query the reply names
// must reach the source rather than be discarded as "not SQL", or no failed
// query on such a source can ever be repaired.
func TestExtractFixedSQL_TextLanguageThatIsNotSQL(t *testing.T) {
	const fixed = "FIND revenue IN orders BY month"
	accepted := map[string]string{
		"json envelope":          `{"action": "sql_fixed", "fixed_sql": "` + fixed + `", "confidence": 90}`,
		"json envelope in fence": "```json\n{\"action\": \"sql_fixed\", \"fixed_sql\": \"" + fixed + "\"}\n```",
		"fenced query":           "Fixed:\n```exampleql\n" + fixed + "\n```",
	}
	for name, content := range accepted {
		t.Run(name, func(t *testing.T) {
			got, err := extractFixedSQL(&gollm.ChatResponse{Content: content}, "ExampleQL")
			if err != nil {
				t.Fatalf("error: %v", err)
			}
			if got != fixed {
				t.Errorf("got %q, want %q", got, fixed)
			}
		})
	}

	refused := map[string]string{
		"prose":           "I cannot fix this query because the schema does not exist.",
		"empty fixed_sql": `{"action": "cannot_fix", "fixed_sql": ""}`,
	}
	for name, content := range refused {
		t.Run("refuses "+name, func(t *testing.T) {
			if got, err := extractFixedSQL(&gollm.ChatResponse{Content: content}, "ExampleQL"); err == nil {
				t.Errorf("accepted %q, want an error", got)
			}
		})
	}

	// SQL is unchanged: a fixed_sql string with no SELECT is still not a query.
	if got, err := extractFixedSQL(&gollm.ChatResponse{Content: `{"fixed_sql": "DROP TABLE users"}`}, ""); err == nil {
		t.Errorf("SQL path accepted %q, want an error", got)
	}
}

func TestSQLFixer_FixSQL_TextLanguageThatIsNotSQL(t *testing.T) {
	const fixed = "FIND revenue IN orders BY channel"
	provider := testutil.NewMockLLMProvider()
	provider.DefaultResponse = &gollm.ChatResponse{
		Content: `{"action": "sql_fixed", "fixed_sql": "` + fixed + `", "confidence": 90}`,
		Usage:   gollm.Usage{InputTokens: 10, OutputTokens: 5},
	}
	client, _ := New(provider, "mock-model")
	fixer := NewSQLFixer(SQLFixerOptions{
		Client:        client,
		SQLFixPrompt:  "Fix {{ORIGINAL_SQL}}",
		Dataset:       "ds",
		QueryLanguage: "ExampleQL",
	})

	res, err := fixer.FixSQL(context.Background(), "FIND revenu IN orders", "unknown field revenu", 0, queryexec.FixOpts{})
	if err != nil {
		t.Fatalf("FixSQL: %v", err)
	}
	if res.FixedSQL != fixed {
		t.Errorf("FixedSQL = %q, want %q", res.FixedSQL, fixed)
	}
}
