package askserve

import (
	"strings"
	"testing"
)

// The JSON-text action's free-text key is "intent". Claude Opus 5.5 and
// Sonnet 5.5 refuse (stop_reason "refusal", no content) a conversation that
// asks for a JSON field named "thinking", and Opus 5.5 refuses a per-step
// "rationale" at random (category reasoning_extraction). It is not
// "purpose" because the query action already carries one.

func TestParseTurnAction_AcceptsIntentKey(t *testing.T) {
	act, err := parseTurnAction(`{"intent":"count first","query":"SELECT 1","purpose":"how many"}`)
	if err != nil {
		t.Fatalf("parseTurnAction: %v", err)
	}
	if act.Kind != actQuery || act.Thinking != "count first" {
		t.Errorf("kind = %v, thinking = %q", act.Kind, act.Thinking)
	}
}

// Replies under the earlier keys keep parsing; the current key wins.
func TestParseTurnAction_AcceptsLegacyKeys(t *testing.T) {
	for _, key := range []string{"thinking", "rationale"} {
		act, err := parseTurnAction(`{"` + key + `":"legacy","query":"SELECT 1"}`)
		if err != nil {
			t.Fatalf("%s: parseTurnAction: %v", key, err)
		}
		if act.Thinking != "legacy" {
			t.Errorf("%s: thinking = %q", key, act.Thinking)
		}
	}
	act, err := parseTurnAction(`{"rationale":"old","intent":"new","query":"SELECT 1"}`)
	if err != nil {
		t.Fatalf("parseTurnAction: %v", err)
	}
	if act.Thinking != "new" {
		t.Errorf("thinking = %q, want the current key to win", act.Thinking)
	}
}

func TestPrompt_NeverAsksForAnOldKey(t *testing.T) {
	single := &ProjectRuntime{Datasources: []DatasourceInfo{{ID: "wh_a"}}, PrimaryID: "wh_a"}
	pinned, _ := single.resolveTurnRouting("")
	multiRT := &ProjectRuntime{Datasources: []DatasourceInfo{{ID: "wh_a"}, {ID: "wh_b"}}, PrimaryID: "wh_a"}
	multi, _ := multiRT.resolveTurnRouting("")
	for name, p := range map[string]string{
		"single": buildSystemPrompt(single, pinned, Config{}, true, nil, "", ""),
		"multi":  buildSystemPrompt(multiRT, multi, Config{}, true, nil, "", ""),
	} {
		for _, key := range []string{`"thinking"`, `"rationale"`} {
			if strings.Contains(p, key) {
				t.Errorf("%s text prompt asks for a %s key", name, key)
			}
		}
		if !strings.Contains(p, `"intent"`) {
			t.Errorf("%s text prompt should show the \"intent\" key", name)
		}
	}
}
