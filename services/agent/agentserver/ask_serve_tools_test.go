package agentserver

import (
	"context"
	"testing"

	gomutation "github.com/decisionbox-io/decisionbox/libs/go-common/askmutation"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/askserve"
)

// A registered read tool reaches the loop as a read tool, with its hooks, and
// a call carries the turn's identity, image capability and query rows to it
// and its images back.
func TestBuildMutationTools_ReadToolRoundTrip(t *testing.T) {
	gomutation.ResetForTest()
	t.Cleanup(gomutation.ResetForTest)

	var gotTurn gomutation.Turn
	var gotReq gomutation.Request
	gomutation.RegisterTool(gomutation.Tool{
		Name:       "run_python",
		Kind:       gomutation.KindRead,
		Permission: "ask.attach_files",
		Offered:    func(_ context.Context, t gomutation.Turn) bool { gotTurn = t; return true },
		Prompt:     func(_ context.Context, t gomutation.Turn) string { return "FILES " + t.SessionID },
		Run: func(_ context.Context, r gomutation.Request) (gomutation.Result, error) {
			gotReq = r
			return gomutation.Result{Output: "ok", Images: []gollm.Image{{MediaType: "image/png", Data: []byte("p")}}}, nil
		},
	})
	gomutation.RegisterTool(gomutation.Tool{Name: "save_note", Run: func(context.Context, gomutation.Request) (gomutation.Result, error) {
		return gomutation.Result{}, nil
	}})

	tools := buildMutationTools(nil)
	if len(tools) != 2 {
		t.Fatalf("tools = %d", len(tools))
	}
	var rd, wr askserve.MutationTool
	for _, mt := range tools {
		if mt.Name == "run_python" {
			rd = mt
		} else {
			wr = mt
		}
	}
	if rd.Kind != askserve.ToolRead || rd.Permission != "ask.attach_files" || rd.Offered == nil || rd.Prompt == nil {
		t.Fatalf("read tool = %+v", rd)
	}
	if wr.Kind != askserve.ToolMutation || wr.Offered != nil || wr.Prompt != nil {
		t.Fatalf("a tool without hooks stays a plain mutation: %+v", wr)
	}

	ti := askserve.TurnInfo{ProjectID: "p", SessionID: "s", TurnID: "t", CallerSub: "u", ImagesSupported: true}
	if !rd.Offered(context.Background(), ti) || gotTurn.SessionID != "s" || !gotTurn.ImagesSupported || gotTurn.CallerSub != "u" {
		t.Fatalf("Offered saw %+v", gotTurn)
	}
	if p := rd.Prompt(context.Background(), ti); p != "FILES s" {
		t.Fatalf("Prompt = %q", p)
	}

	out, err := rd.Run(context.Background(), askserve.MutationInput{
		ProjectID: "p", SessionID: "s", TurnID: "t", ImagesSupported: true,
		QueryResults: []askserve.TurnQueryResult{{Step: "q1", Datasource: "default", Columns: []string{"a"}, Rows: []map[string]any{{"a": 1}}, RowCount: 1}},
	})
	if err != nil || out.Output != "ok" || len(out.Images) != 1 {
		t.Fatalf("out = %+v, %v", out, err)
	}
	if !gotReq.ImagesSupported || len(gotReq.QueryResults) != 1 || gotReq.QueryResults[0].Step != "q1" || gotReq.QueryResults[0].RowCount != 1 {
		t.Fatalf("request = %+v", gotReq)
	}
	if queryResultsOf(nil) != nil {
		t.Fatal("no results is nil")
	}
}
