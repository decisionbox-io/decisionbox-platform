package askserve

import (
	"context"
	"errors"
	"strings"
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/testutil"
)

func readTool(name string, run func(ctx context.Context, in MutationInput) (MutationOutput, error)) MutationTool {
	return MutationTool{
		Name:        name,
		Description: "Read the attached files.",
		InputSchema: map[string]any{"type": "object"},
		Kind:        ToolRead,
		Run:         run,
	}
}

func readCfg() Config {
	return Config{MaxRounds: 8, MaxQueriesPerTurn: 6, MaxFetchRows: 1000, PreviewRows: 50}
}

// A read tool is offered to a viewer (a write is not), its success grounds
// the answer, and its output is recorded on a clean event.
func TestLoopTools_ReadToolOfferedToViewerAndGrounds(t *testing.T) {
	wh := testutil.NewMockWarehouseProvider("ds")
	calls := 0
	rd := readTool("run_python", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		calls++
		return MutationOutput{Output: "total = 42"}, nil
	})
	wr := MutationTool{Name: "save_note", Description: "Save.", InputSchema: map[string]any{"type": "object"},
		Run: func(ctx context.Context, in MutationInput) (MutationOutput, error) { return MutationOutput{}, nil }}
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall("run_python", map[string]any{"code": "print(1)"}),
		toolCall(string(actAnswer), map[string]any{"text": "The file's total is 42."}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{rd, wr}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "what is the total?", CallerRole: "viewer"})

	if !hasTool(p.reqs[0].Tools, "run_python") {
		t.Fatal("a read tool must be offered to a viewer")
	}
	if hasTool(p.reqs[0].Tools, "save_note") {
		t.Fatal("a write must still not be offered to a viewer")
	}
	if calls != 1 {
		t.Fatalf("run_python ran %d times, want 1", calls)
	}
	if !hasTool(p.reqs[1].Tools, string(actAnswer)) {
		t.Fatal("a successful read must unlock answer")
	}
	if len(store.events) != 1 || store.events[0].Name != "run_python" || store.events[0].Error != "" || store.events[0].Output != "total = 42" {
		t.Fatalf("events = %+v", store.events)
	}
	if store.final.Status != commonmodels.AskTurnStatusDone {
		t.Fatalf("final = %+v", store.final)
	}
}

// A failed read is fed back as an error and does not ground the turn.
func TestExecRead_FailureIsNotGrounding(t *testing.T) {
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	st := &turnState{req: TurnRequest{TurnID: "t1", ProjectID: "p1"}}
	rd := readTool("run_python", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		return MutationOutput{}, errors.New("no such file")
	})
	obs, images := r.execRead(context.Background(), &ProjectRuntime{ImagesSupported: true}, st, rd, gollm.ToolCall{ID: "c1", Name: "run_python"})
	if st.groundedEvents != 0 || st.canAnswer() {
		t.Fatal("a failed read must not ground the turn")
	}
	if !strings.Contains(obs, "no such file") || images != nil {
		t.Fatalf("obs = %q, images = %v", obs, images)
	}
	if len(store.events) != 1 || store.events[0].Error == "" {
		t.Fatalf("events = %+v", store.events)
	}
}

// Images reach the model only when the turn's model can take them, and never
// the persisted event.
func TestLoopTools_ReadToolImagesOnlyWhenSupported(t *testing.T) {
	for _, supported := range []bool{true, false} {
		wh := testutil.NewMockWarehouseProvider("ds")
		var sawSupported bool
		rd := readTool("view_image", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
			sawSupported = in.ImagesSupported
			return MutationOutput{Output: "Showed page 1 of a.pdf.", Images: []gollm.Image{{MediaType: "image/png", Data: []byte("png")}}}, nil
		})
		p := &scriptedToolProvider{responses: []gollm.ChatResponse{
			toolCall("view_image", map[string]any{"path": "a.png"}),
			toolCall(string(actAnswer), map[string]any{"text": "It shows a chart."}),
		}}
		store := &fakeStore{}
		r := &runner{cfg: readCfg(), store: store}
		rt := toolRuntime(p, wh, nil, "")
		rt.ImagesSupported = supported
		rt.MutationTools = []MutationTool{rd}

		r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "what is in the picture?", CallerRole: "viewer"})

		if sawSupported != supported {
			t.Fatalf("supported=%v: the tool was told %v", supported, sawSupported)
		}
		var got []gollm.Image
		for _, m := range p.reqs[1].Messages {
			for _, tr := range m.ToolResults {
				got = append(got, tr.Images...)
			}
		}
		if supported && len(got) != 1 {
			t.Fatalf("supported: want the image on the tool result, got %d", len(got))
		}
		if !supported && len(got) != 0 {
			t.Fatalf("unsupported: no image may reach the model, got %d", len(got))
		}
		if _, isString := store.events[0].Output.(string); !isString {
			t.Fatalf("the persisted event must carry only the text output, got %T", store.events[0].Output)
		}
	}
}

// A tool whose Offered hook says no is neither offered nor run, and its prompt
// block is not added.
func TestLoopTools_ReadToolNotOfferedWhenHookSaysNo(t *testing.T) {
	wh := testutil.NewMockWarehouseProvider("ds")
	ran := false
	rd := readTool("run_python", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		ran = true
		return MutationOutput{Output: "x"}, nil
	})
	var asked TurnInfo
	rd.Offered = func(ctx context.Context, ti TurnInfo) bool { asked = ti; return false }
	rd.Prompt = func(ctx context.Context, ti TurnInfo) string { return "ATTACHED FILES: a.xlsx" }
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall("run_python", map[string]any{"code": "print(1)"}),
		toolCall(string(actQuery), map[string]any{"query": "SELECT 1 FROM ds.t"}),
		toolCall(string(actAnswer), map[string]any{"text": "ok"}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{rd}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "x", CallerSub: "u1", CallerRole: "viewer"})

	if asked.SessionID != "s1" || asked.ProjectID != "p1" || asked.CallerSub != "u1" {
		t.Fatalf("Offered was asked about %+v", asked)
	}
	if hasTool(p.reqs[0].Tools, "run_python") {
		t.Fatal("a tool its hook rejected must not be offered")
	}
	if strings.Contains(p.reqs[0].SystemPrompt, "ATTACHED FILES") {
		t.Fatal("a tool that is not offered must not add its prompt block")
	}
	if ran {
		t.Fatal("a call to a tool that was not offered must be refused, not run")
	}
}

// An offered read tool's prompt block is in the system prompt, and the
// grounding rule names it as evidence.
func TestBuildSystemPromptForTools_ReadToolAndPromptBlock(t *testing.T) {
	rd := readTool("run_python", nil)
	out := buildSystemPromptForTools(&ProjectRuntime{}, turnRouting{}, Config{}, false, []MutationTool{rd}, nil, "", "", []string{"ATTACHED FILES\n- budget.xlsx"})
	if !strings.Contains(out, "- run_python: Read the attached files.") {
		t.Fatal("the read tool must be listed")
	}
	if !strings.Contains(out, "ATTACHED FILES\n- budget.xlsx") {
		t.Fatal("the plugin's prompt block must be included")
	}
	if !strings.Contains(out, "query_data, search_tables, lookup_schema, or run_python call") {
		t.Fatalf("the grounding rule must name the read tool as evidence:\n%s", out)
	}
	if strings.Contains(out, "You are NOT read-only") {
		t.Fatal("a read tool must not be described as a write")
	}
}

// The grounding evidence list reads as before when no read tool is offered.
func TestOrList(t *testing.T) {
	cases := map[string][]string{
		"":                                nil,
		"a":                               {"a"},
		"a or b":                          {"a", "b"},
		"query_data, search_tables, or c": {"query_data", "search_tables", "c"},
	}
	for want, in := range cases {
		if got := orList(in); got != want {
			t.Errorf("orList(%v) = %q, want %q", in, got, want)
		}
	}
}

// A read tool receives the turn's query results with their fetched rows.
func TestLoopTools_ReadToolSeesQueryRows(t *testing.T) {
	wh := testutil.NewMockWarehouseProvider("ds")
	var got []TurnQueryResult
	rd := readTool("run_python", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		got = in.QueryResults
		return MutationOutput{Output: "joined"}, nil
	})
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall(string(actQuery), map[string]any{"query": "SELECT 1 FROM ds.t"}),
		toolCall("run_python", map[string]any{"code": "print(1)"}),
		toolCall(string(actAnswer), map[string]any{"text": "ok"}),
	}}
	store := &fakeStore{}
	r := &runner{cfg: readCfg(), store: store}
	rt := toolRuntime(p, wh, nil, "")
	rt.MutationTools = []MutationTool{rd}

	r.run(context.Background(), rt, TurnRequest{TurnID: "t1", SessionID: "s1", ProjectID: "p1", Question: "join", CallerRole: "viewer"})

	if len(got) != 1 || got[0].Step != "q1" || got[0].Datasource == "" {
		t.Fatalf("query results handed to the read tool = %+v", got)
	}
}

// On a multi-datasource project, a conversation with attached files skips
// the datasource router: the question may be about the files, which the
// router cannot see, and a clarification would end the turn first.
func TestRouter_SkippedWhenAReadToolIsOffered(t *testing.T) {
	ensureToolProvider()
	ran := false
	rd := readTool("run_python", func(ctx context.Context, in MutationInput) (MutationOutput, error) {
		ran = true
		return MutationOutput{Output: "total = 42"}, nil
	})
	p := &scriptedToolProvider{responses: []gollm.ChatResponse{
		toolCall("run_python", map[string]any{"code": "print(1)"}),
		toolCall(string(actAnswer), map[string]any{"text": "The file's total is 42."}),
	}}
	rt := twoDatasourceRuntime(p, testutil.NewMockWarehouseProvider("sales"), testutil.NewMockWarehouseProvider("crm"), nil, nil)
	rt.AIClient.SetProvenance("p1", "", "test-tools")
	rt.MutationTools = []MutationTool{rd}

	store := runRouted(t, rt, "what is the total in my file?")

	if len(p.reqs) == 0 || !hasTool(p.reqs[0].Tools, "run_python") {
		t.Fatal("the first model call must be the answering loop, not the router")
	}
	if store.final.RoutingClarify || !ran || store.final.Status != commonmodels.AskTurnStatusDone {
		t.Fatalf("final = %+v, ran = %v", store.final, ran)
	}
}

// A read tool's structured output is fed back as JSON; no output at all is
// said in words rather than sent as nothing.
func TestExecRead_OutputShapes(t *testing.T) {
	r := &runner{cfg: readCfg(), store: &fakeStore{}}
	call := gollm.ToolCall{ID: "c1", Name: "run_python"}
	cases := []struct {
		out  any
		want string
	}{
		{map[string]any{"rows": 3}, `{"rows":3}`},
		{nil, "run_python completed with no output."},
		{"", "run_python completed with no output."},
	}
	for _, c := range cases {
		st := &turnState{req: TurnRequest{TurnID: "t1"}}
		rd := readTool("run_python", func(context.Context, MutationInput) (MutationOutput, error) {
			return MutationOutput{Output: c.out}, nil
		})
		obs, _ := r.execRead(context.Background(), &ProjectRuntime{}, st, rd, call)
		if obs != c.want || st.groundedEvents != 1 {
			t.Errorf("output %#v: obs=%q grounded=%d", c.out, obs, st.groundedEvents)
		}
	}
}
