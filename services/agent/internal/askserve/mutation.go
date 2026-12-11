package askserve

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
)

// MutationTool is a plugin tool the ask loop may offer, supplied by the
// agentserver wiring from the go-common askmutation registry (enterprise fills
// it; a community build registers none, so none are offered — the read-only
// behaviour is unchanged). The loop treats it as an opaque named tool: it
// forwards the model's arguments and records the result on the transcript.
//
// Most are writes (Kind ToolMutation): a mutation is NOT evidence — it never
// grounds a data answer — but a successful one lets the model finish the turn
// (e.g. to confirm "saved"). A read tool (Kind ToolRead) observes something the
// caller may see — the files attached to the conversation — and a successful
// one IS evidence. An external tool (Kind ToolExternal) reaches outside the
// project: a successful one lets the model answer a question about the
// outside world, but it is never evidence about the project's data, and what
// it returns reaches the transcript as citations.
type MutationTool struct {
	Name        string
	Description string
	InputSchema map[string]any
	// Permission is the permission a caller must hold to be offered this tool
	// when the turn carries resolved permissions (see turnState.mayUse).
	// Empty: any caller who may write (a read tool: any caller).
	Permission string
	// Kind is ToolMutation (the default), ToolRead or ToolExternal.
	Kind ToolKind
	// Personal: the tool touches only the caller's own data, so any caller
	// may use it (see askmutation.Tool.Personal).
	Personal bool
	// Offered, when set, decides per turn whether the tool is offered at all.
	// Nil: always.
	Offered func(ctx context.Context, t TurnInfo) bool
	// Prompt, when set, returns text added to the system prompt of a turn the
	// tool is offered on.
	Prompt func(ctx context.Context, t TurnInfo) string
	// Run performs the call. The agentserver binds any storage handle it
	// needs into the closure, so the loop stays storage-agnostic.
	Run func(ctx context.Context, in MutationInput) (MutationOutput, error)
}

// ToolKind mirrors askmutation.Kind.
type ToolKind string

const (
	// ToolMutation is a write (the zero value).
	ToolMutation ToolKind = ""
	// ToolRead observes and changes nothing.
	ToolRead ToolKind = "read"
	// ToolExternal fetches facts from outside the project.
	ToolExternal ToolKind = "external"
)

// TurnInfo identifies the turn a tool's Offered / Prompt hook is asked about.
type TurnInfo struct {
	ProjectID       string
	SessionID       string
	TurnID          string
	CallerSub       string
	ImagesSupported bool
}

// MutationInput is the per-call context handed to a plugin tool.
type MutationInput struct {
	ProjectID string
	SessionID string
	TurnID    string
	CallerSub string
	Args      map[string]any
	// ImagesSupported says MutationOutput.Images will reach the model.
	ImagesSupported bool
	// QueryResults are this turn's successful query results so far, with
	// their fetched rows. Read and external tools only.
	QueryResults []TurnQueryResult
	// Observed is the other text the turn has seen (knowledge passages,
	// insight descriptions). External tools only.
	Observed []string
}

// TurnQueryResult is one successful query_data result of the turn.
type TurnQueryResult struct {
	Step       string
	Datasource string
	Columns    []string
	Rows       []map[string]any
	RowCount   int
}

// MutationOutput is a plugin tool's result: an optional approvable proposal id
// (stamped on the ToolEvent), the payload fed back to the model, an optional
// deterministic acknowledgement for an ungrounded finish (see askmutation.Result),
// and, for a read tool, images shown to the model (never persisted).
type MutationOutput struct {
	ProposalID string
	Output     any
	Ack        string
	Images     []gollm.Image
	// Citations are the outside sources an external tool's result rests on.
	Citations []Citation
}

// Citation is one outside source an external tool returned.
type Citation struct {
	URL       string
	Title     string
	FetchedAt time.Time
	Excerpt   string
}

// isRead reports whether t is a read tool.
func (t MutationTool) isRead() bool { return t.Kind == ToolRead }

// isExternal reports whether t is an external tool.
func (t MutationTool) isExternal() bool { return t.Kind == ToolExternal }

// deferWrite records that a write TOOL was refused because it was batched with
// other calls. Keyed by tool NAME (a set, not a counter, and not keyed on args):
// re-batching the same write is idempotent, and the model's re-issue of a deferred
// write legitimately carries different args (observed figures, normalized fields),
// so a completion of the SAME tool clears it. This trades exact per-call precision
// (a rare "two distinct saves, one dropped" corner) for correctness on the common
// re-issue-with-different-args path — no false "not saved" warning after a save.
func (st *turnState) deferWrite(tc gollm.ToolCall) {
	if st.pendingWrites == nil {
		st.pendingWrites = make(map[string]struct{})
	}
	st.pendingWrites[tc.Name] = struct{}{}
}

// completeWrite retires the pending entry for a write tool that ran to completion,
// by tool name. A name that isn't pending (a write issued alone the first time) is
// a no-op, so it never spuriously clears an unrelated deferred write.
func (st *turnState) completeWrite(name string) {
	delete(st.pendingWrites, name)
}

// hasPendingWrite reports whether any requested write was deferred and not since
// completed — gates the outstanding-write nudge and the terminal disclosure.
func (st *turnState) hasPendingWrite() bool { return len(st.pendingWrites) > 0 }

// cloneArgs returns a DEEP copy of a tool-call args map, so the persisted tool
// event keeps the model's pristine input even if a plugin executor normalizes or
// defaults the map it receives in place — including nested objects/arrays.
func cloneArgs(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = deepCopyJSON(v)
	}
	return out
}

// deepCopyJSON deep-copies a JSON-decoded value (map/slice/scalar). Scalars
// (string, float64, bool, nil) are immutable and returned as-is; nested maps and
// slices are copied recursively so a plugin can't mutate the original through a
// shared reference.
func deepCopyJSON(v any) any {
	switch t := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(t))
		for k, vv := range t {
			m[k] = deepCopyJSON(vv)
		}
		return m
	case []any:
		s := make([]any, len(t))
		for i, vv := range t {
			s[i] = deepCopyJSON(vv)
		}
		return s
	default:
		return v
	}
}

// reservedToolName reports whether name collides with a built-in read-only or
// terminal tool. A registered mutation tool that shadows one is dropped — never
// offered (mutationDefs) and never dispatched (ProjectRuntime.mutationTool) — so
// a misnamed enterprise tool can't intercept a core query/search/answer call or
// send a duplicate tool definition to the provider.
func reservedToolName(name string) bool {
	switch actionKind(name) {
	case actQuery, actLookup, actSearch, actSearchInsights, actSearchKnowledge, actRenderChart, actAnswer, actClarify, actDecline:
		return true
	}
	return false
}

// mutationDefs projects the runtime's mutation tools to the LLM tool wire shape,
// skipping any that shadow a built-in tool name.
func mutationDefs(tools []MutationTool) []gollm.ToolDefinition {
	out := make([]gollm.ToolDefinition, 0, len(tools))
	for _, t := range tools {
		if reservedToolName(t.Name) {
			continue
		}
		out = append(out, gollm.ToolDefinition{Name: t.Name, Description: t.Description, InputSchema: t.InputSchema})
	}
	return out
}

// execMutation runs one mutation tool call and records a (non-grounding) tool
// event carrying any proposal id it produced. A failure is surfaced to the model
// as a tool error so it can retry or explain, never crashing the turn.
func (r *runner) execMutation(ctx context.Context, st *turnState, mt MutationTool, tc gollm.ToolCall) string {
	// Hand the executor its OWN copy of the args: a plugin that normalizes/defaults
	// them in place must not mutate the model's input, so the persisted event keeps
	// the pristine args the model emitted (replay/audit) and tc.Input is untouched.
	ev := commonmodels.ToolEvent{Round: st.round, Name: mt.Name, Args: tc.Input}
	start := time.Now()
	out, err := mt.Run(ctx, MutationInput{
		ProjectID: st.req.ProjectID,
		SessionID: st.req.SessionID,
		TurnID:    st.req.TurnID,
		CallerSub: st.req.CallerSub,
		Args:      cloneArgs(tc.Input),
	})
	ev.LatencyMS = time.Since(start).Milliseconds()
	if err != nil {
		ev.Error = err.Error()
		r.emitTool(ctx, st, ev, false)
		return fmt.Sprintf("%s failed: %s", mt.Name, err.Error())
	}
	ev.ProposalID = out.ProposalID
	ev.Output = out.Output
	// A mutation is not evidence — it must not unlock a grounded DATA answer — so
	// it is always emitted as non-grounding.
	r.emitTool(ctx, st, ev, false)

	// The write tool ran to completion (nil error): the user's requested write has
	// been serviced, so retire its matching outstanding-write entry (by key — so
	// re-issuing a specific deferred write clears exactly that one, and completing
	// an un-deferred write clears nothing) and let the model finish the turn to
	// report the outcome (mutationsDone gates canAnswer). This holds whether or not
	// a proposal came back — a no-op / already-exists is still a completed outcome
	// the user should hear about.
	st.mutationsDone++
	st.completeWrite(mt.Name)
	// Remember the tool's own acknowledgement so an ungrounded finish can say
	// what actually happened rather than the generic proposal wording. The most
	// recent one wins: it describes the outcome the user is waiting to hear about.
	if out.Ack != "" {
		st.mutationAck = out.Ack
	}

	// Feed the tool's own output back so a mutation that reports details (an
	// "already exists", a validation note, the created id) is visible to the
	// model, per the askmutation Result contract.
	suffix := ""
	if out.Output != nil {
		if raw, err := json.Marshal(out.Output); err == nil {
			suffix = " Result: " + string(raw)
		}
	}
	if out.ProposalID == "" {
		// Nil error but no proposal id — ProposalID is optional, so this covers a
		// no-op, an already-exists, and a tool whose result IS the outcome rather
		// than something to approve. The wording must not imply the call fell
		// short: it is a success, just not one that produced an approval. What it
		// must still avoid is claiming something was saved for approval
		// (writesSaved stays flat → an ungrounded finish acknowledges the outcome
		// without a false "saved").
		return fmt.Sprintf("%s completed. Tell the user what happened, following any instruction in the result below; it produced nothing for them to approve, so do not say a change was saved and is awaiting approval.", mt.Name) + suffix
	}
	// A real proposal was created: acknowledge the save.
	st.writesSaved++
	return fmt.Sprintf("%s succeeded — it created a pending change (id %s) the user can review and apply; tell the user it was saved and awaits their approval.", mt.Name, out.ProposalID) + suffix
}

// execRead runs one read tool call and records its tool event. A successful
// read is evidence (it grounds the answer, like a query); a failure is fed
// back as a tool error so the model can correct itself. Images come back for
// the model only when the turn's model can take them; they are never put on
// the persisted event.
func (r *runner) execRead(ctx context.Context, rt *ProjectRuntime, st *turnState, mt MutationTool, tc gollm.ToolCall) (string, []gollm.Image) {
	ev := commonmodels.ToolEvent{Round: st.round, Name: mt.Name, Args: tc.Input}
	start := time.Now()
	out, err := mt.Run(ctx, MutationInput{
		ProjectID:       st.req.ProjectID,
		SessionID:       st.req.SessionID,
		TurnID:          st.req.TurnID,
		CallerSub:       st.req.CallerSub,
		Args:            cloneArgs(tc.Input),
		ImagesSupported: rt.ImagesSupported,
		QueryResults:    st.queryRows,
	})
	ev.LatencyMS = time.Since(start).Milliseconds()
	if err != nil {
		ev.Error = err.Error()
		r.emitTool(ctx, st, ev, false)
		return fmt.Sprintf("%s failed: %s", mt.Name, err.Error()), nil
	}
	ev.Output = out.Output
	r.emitTool(ctx, st, ev, true)

	obs := ""
	switch v := out.Output.(type) {
	case nil:
	case string:
		obs = v
	default:
		if raw, err := json.Marshal(v); err == nil {
			obs = string(raw)
		}
	}
	if obs == "" {
		obs = mt.Name + " completed with no output."
	}
	if !rt.ImagesSupported {
		return obs, nil
	}
	return obs, out.Images
}

// execExternal runs one external tool call. Its event never grounds the turn:
// what it returns is about the outside world, so it must not unlock an answer
// stated as the project's data. A success still lets the turn answer
// (externalDone, see canAnswer), and its citations are kept for the turn's
// sources. The tool receives what the turn has observed so it can refuse
// outbound text that repeats the project's data.
func (r *runner) execExternal(ctx context.Context, st *turnState, mt MutationTool, tc gollm.ToolCall) string {
	ev := commonmodels.ToolEvent{Round: st.round, Name: mt.Name, Args: tc.Input}
	start := time.Now()
	out, err := mt.Run(ctx, MutationInput{
		ProjectID:    st.req.ProjectID,
		SessionID:    st.req.SessionID,
		TurnID:       st.req.TurnID,
		CallerSub:    st.req.CallerSub,
		Args:         cloneArgs(tc.Input),
		QueryResults: st.queryRows,
		Observed:     st.observedTexts(),
	})
	ev.LatencyMS = time.Since(start).Milliseconds()
	if err != nil {
		ev.Error = err.Error()
		r.emitTool(ctx, st, ev, false)
		return fmt.Sprintf("%s failed: %s", mt.Name, err.Error())
	}
	ev.Output = out.Output
	r.emitTool(ctx, st, ev, false)
	st.externalDone++
	st.citations = append(st.citations, out.Citations...)

	obs := ""
	switch v := out.Output.(type) {
	case nil:
	case string:
		obs = v
	default:
		if raw, err := json.Marshal(v); err == nil {
			obs = string(raw)
		}
	}
	if obs == "" {
		obs = mt.Name + " completed with no output."
	}
	return obs
}

// observedTexts is the text the turn has seen outside its query results:
// knowledge passages and insight descriptions. External tools check outbound
// text against it.
func (st *turnState) observedTexts() []string {
	out := make([]string, 0, len(st.knowledgeHits)+len(st.insightHits))
	for _, k := range st.knowledgeHits {
		if k.Text != "" {
			out = append(out, k.Text)
		}
	}
	for _, h := range st.insightHits {
		for _, s := range []string{h.Name, h.Description} {
			if s != "" {
				out = append(out, s)
			}
		}
	}
	return out
}
