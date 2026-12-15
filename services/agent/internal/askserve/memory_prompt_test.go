package askserve

import (
	"context"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

const memorySection = ` WHAT THIS CONVERSATION REMEMBERS — "Watch EU churn."`

func TestMemoryBlockReachesBothPromptBuilders(t *testing.T) {
	rt := &ProjectRuntime{}
	for _, c := range []struct{ name, got string }{
		{"json-text", buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", memorySection)},
		{"tools", buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, "", memorySection, nil)},
	} {
		t.Run(c.name, func(t *testing.T) {
			if !strings.Contains(c.got, "Watch EU churn.") {
				t.Errorf("the memory did not reach the prompt:\n%s", c.got)
			}
		})
	}
}

func TestNoMemoryLeavesThePromptExactlyAsItWas(t *testing.T) {
	// Every conversation that is not a bot one sends "": its prompt must
	// be byte-for-byte what it was.
	rt := &ProjectRuntime{}
	for _, m := range []string{"", "  \n\t "} {
		if buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, profileSection, m) != buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, profileSection, "") {
			t.Errorf("text prompt changed for %q", m)
		}
		if buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, profileSection, m, nil) != buildSystemPromptForTools(rt, turnRouting{}, Config{}, false, nil, nil, profileSection, "", nil) {
			t.Errorf("tools prompt changed for %q", m)
		}
	}
}

func TestMemoryIsWrittenAfterTheProfile(t *testing.T) {
	// Who the person is first, then what this conversation remembers.
	got := buildSystemPromptForTools(&ProjectRuntime{}, turnRouting{}, Config{}, false, nil, nil, profileSection, memorySection, nil)
	pi, mi := strings.Index(got, "Leads retention."), strings.Index(got, "Watch EU churn.")
	if pi < 0 || mi < 0 || pi > mi {
		t.Errorf("profile=%d memory=%d — want both, profile first", pi, mi)
	}
}

func TestMemoryBlockIsBoundedWhateverTheCallerSends(t *testing.T) {
	rt := &ProjectRuntime{}
	huge := strings.Repeat("ş", memoryBlockCap*3)
	got := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", huge)
	base := buildSystemPrompt(rt, turnRouting{}, Config{}, false, nil, "", "")
	if added := len([]rune(got)) - len([]rune(base)); added > memoryBlockCap+8 {
		t.Errorf("memory section added %d runes, cap is %d", added, memoryBlockCap)
	}
	if !strings.Contains(got, "ş…") {
		t.Error("a clipped memory block should end with an ellipsis, cut on a rune boundary")
	}
}

func TestLoopTools_PersonalToolOfferedToViewer(t *testing.T) {
	// A personal tool touches only the caller's own data (their bot
	// memory), so a viewer is offered it — while an ordinary write registered
	// beside it is still withheld from the same viewer.
	wh := testutil.NewMockWarehouseProvider("ds")
	run := func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		return MutationOutput{Output: "ok"}, nil
	}
	personal := MutationTool{Name: "remember", Description: "Remember.", InputSchema: map[string]any{"type": "object"}, Personal: true, Run: run}
	write := MutationTool{Name: "save_note", Description: "Save.", InputSchema: map[string]any{"type": "object"}, Run: run}
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall(string(actQuery), map[string]any{"query": "SELECT 1 FROM ds.t"}),
		toolCall(string(actAnswer), map[string]any{"text": "ok"}),
	}}
	r := &runner{cfg: Config{MaxRounds: 8, MaxQueriesPerTurn: 6, MaxFetchRows: 1000, PreviewRows: 50}, store: &fakeStore{}}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{personal, write}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "remember EU", CallerRole: "viewer"})

	if len(p.reqs) == 0 {
		t.Fatal("no model request was made")
	}
	if !hasTool(p.reqs[0].Tools, "remember") {
		t.Error("a personal tool must be offered to a viewer")
	}
	for _, req := range p.reqs {
		if hasTool(req.Tools, "save_note") {
			t.Fatal("an ordinary write must still not be offered to a viewer")
		}
	}
}

func TestLoopTools_PersonalToolStillRespectsItsOfferedHook(t *testing.T) {
	// Personal widens who may use a tool, never where it appears: the hook
	// that keeps it to bot conversations still decides.
	wh := testutil.NewMockWarehouseProvider("ds")
	personal := MutationTool{
		Name: "remember", Description: "Remember.", InputSchema: map[string]any{"type": "object"}, Personal: true,
		Offered: func(context.Context, TurnInfo) bool { return false },
		Run: func(ctx context.Context, in MutationInput) (MutationOutput, error) {
			return MutationOutput{}, nil
		},
	}
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall(string(actQuery), map[string]any{"query": "SELECT 1 FROM ds.t"}),
		toolCall(string(actAnswer), map[string]any{"text": "ok"}),
	}}
	r := &runner{cfg: Config{MaxRounds: 8, MaxQueriesPerTurn: 6, MaxFetchRows: 1000, PreviewRows: 50}, store: &fakeStore{}}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{personal}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "hi", CallerRole: "admin"})

	for _, req := range p.reqs {
		if hasTool(req.Tools, "remember") {
			t.Fatal("a personal tool whose Offered hook says no must not be offered")
		}
	}
}

func TestTurnOriginIsCarriedOntoTheFinalRecord(t *testing.T) {
	// A turn the system started for the person (a bot writing first, a
	// scheduled question) must be persisted as such, or the conversation
	// would show it as something they typed.
	wh := testutil.NewMockWarehouseProvider("ds")
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall(string(actQuery), map[string]any{"query": "SELECT 1 FROM ds.t"}),
		toolCall(string(actAnswer), map[string]any{"text": "Revenue rose."}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: Config{MaxRounds: 8, MaxQueriesPerTurn: 6, MaxFetchRows: 1000, PreviewRows: 50}, store: store}

	r.run(context.Background(), toolRuntime(p, wh, nil, ""), TurnRequest{
		TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "Revenue by region?", CallerRole: "viewer",
		Origin: "schedule", ScheduleID: "sc1",
	})

	if store.final == nil {
		t.Fatal("turn was not finalized")
	}
	if store.final.Origin != "schedule" || store.final.ScheduleID != "sc1" {
		t.Errorf("final origin = %q / %q, want schedule / sc1", store.final.Origin, store.final.ScheduleID)
	}
}

func TestWhatAQuestionRepliedToIsCarriedOntoTheFinalRecord(t *testing.T) {
	// A question replying to one of a bot's cards keeps saying so in the
	// conversation, whichever path answered it.
	wh := testutil.NewMockWarehouseProvider("ds")
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall(string(actAnswer), map[string]any{"text": "Because transit is slow."}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: Config{MaxRounds: 8, MaxQueriesPerTurn: 6, MaxFetchRows: 1000, PreviewRows: 50}, store: store}

	r.run(context.Background(), toolRuntime(p, wh, nil, ""), TurnRequest{
		TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "Why?", CallerRole: "viewer",
		ReplyTo: &commonmodels.AskReplyRef{ID: "c1", Title: "Late rate into Rio is up"},
	})

	if store.final == nil {
		t.Fatal("turn was not finalized")
	}
	if got := store.final.ReplyTo; got == nil || got.ID != "c1" || got.Title != "Late rate into Rio is up" {
		t.Errorf("final reply_to = %+v, want c1 / its title", got)
	}
}
