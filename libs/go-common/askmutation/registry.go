// Package askmutation is the registry through which enterprise plugins expose
// tools to the agentic-Ask data-query loop (services/agent/internal/askserve):
// mutation tools (save a note, generate a report) and, since file attachments,
// read tools (read the files attached to the conversation). The loop is a
// read-only reasoning engine in the community platform; this registry is the
// single, generic extension point that lets a plugin add a tool without the
// loop knowing about any particular feature.
//
// A tool's Kind decides how the loop treats it. A mutation is a write: offered
// to members and admins (or by its Permission), run alone, never evidence. A
// read tool observes something the caller may see: offered to every caller (or
// by its Permission), may be batched with other reads, and a successful call is
// evidence an answer can stand on. An external tool reaches outside the
// project (the public web): offered and batched like a read tool, and a
// successful call lets the turn answer, but it is never evidence about the
// project's own data — what it returns is cited as an outside source.
//
// The community build registers nothing, so the loop offers no mutation tools
// and its behaviour is unchanged. The enterprise agent binary blank-imports a
// plugin whose init() calls RegisterTool; because ask-serve runs in that binary,
// the tool is then offered — the same "present ⇒ offered" wiring search_insights
// and the knowledge provider already use.
package askmutation

import (
	"context"
	"fmt"
	"sort"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/mongo"

	"github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// Kind is what a tool does to the project: see the package comment.
type Kind string

const (
	// KindMutation is a write. The zero value, so every tool registered before
	// read tools existed keeps its behaviour.
	KindMutation Kind = ""
	// KindRead observes and changes nothing.
	KindRead Kind = "read"
	// KindExternal fetches facts from outside the project. Its result can
	// carry an answer about the outside world, never one about the project's
	// data, and it reaches the transcript as Citations.
	KindExternal Kind = "external"
)

// Turn identifies the turn a tool's Offered and Prompt hooks are asked about.
type Turn struct {
	ProjectID string
	SessionID string
	TurnID    string
	CallerSub string
	// ImagesSupported says the turn's model can be shown images
	// (Result.Images). A tool that only makes sense with images should not be
	// offered without it.
	ImagesSupported bool
	// Mongo is the shared platform database handle the agent binds at build time.
	Mongo *mongo.Database
}

// QueryResult is one successful query_data result of the current turn, as
// fetched (capped at the serve mode's fetch limit, not the model's preview).
type QueryResult struct {
	// Step is the id the model knows the result by ("q1", "q2", …).
	Step       string
	Datasource string
	Columns    []string
	Rows       []map[string]any
	// RowCount is what the source reported; more than len(Rows) means Rows
	// stops at the fetch cap.
	RowCount int
}

// Request is the per-call context a tool receives. The agent binds the
// shared Mongo handle (the loop itself stays storage-agnostic); the rest is the
// turn identity the tool stamps on whatever it persists.
type Request struct {
	// ProjectID scopes the mutation. Tools MUST refuse to write outside it.
	ProjectID string
	// SessionID / TurnID identify the Ask conversation + turn, for correlating
	// the resulting proposal back to the transcript.
	SessionID string
	TurnID    string
	// CallerSub is the auth subject of the user whose Ask call produced this,
	// recorded for audit. Empty under NoAuth — not an authorization input.
	CallerSub string
	// Args is the tool input as the model emitted it.
	Args map[string]any
	// Mongo is the shared platform database handle the agent binds at build time.
	Mongo *mongo.Database
	// ImagesSupported says the turn's model can be shown Result.Images.
	ImagesSupported bool
	// QueryResults are the turn's successful query results so far, in order.
	// Set for read and external tools only. An external tool uses them to
	// refuse outbound text that repeats the project's data.
	QueryResults []QueryResult
	// Observed is the other text the turn has seen so far (knowledge
	// passages, insight descriptions). Set for external tools only, for the
	// same check.
	Observed []string
}

// Citation is one outside source an external tool's result rests on. The loop
// records it on the turn as a citation the reader can follow.
type Citation struct {
	URL       string
	Title     string
	FetchedAt time.Time
	// Excerpt is a short passage shown with the citation. Optional.
	Excerpt string
}

// Result is what a tool returns. A tool that produced an approvable
// proposal sets ProposalID so the loop can stamp it on the transcript's
// ToolEvent; Output is the payload fed back to the model.
type Result struct {
	ProposalID string
	Output     any
	// Ack is the sentence the loop uses when this tool's outcome ends a turn
	// that gathered no query evidence. The loop replaces the model's prose in
	// that case (an ungrounded answer could carry invented figures) and
	// otherwise falls back to a generic acknowledgement — which can only
	// describe a proposal, because the loop has no idea what a plugin's tool
	// actually did. A tool whose outcome is something else entirely should say
	// so here.
	//
	// It is PLUGIN text, never model text: supply a fixed sentence, never
	// anything derived from the model's arguments, or the safety property the
	// deterministic acknowledgement exists for is lost. Optional.
	Ack string
	// Images are shown to the model with Output (read tools only, and only
	// when Request.ImagesSupported). They are never persisted on the
	// transcript, so Output should say what was shown.
	Images []llm.Image
	// Citations are the outside sources an external tool's result rests on.
	// External tools only.
	Citations []Citation
}

// Executor runs one tool invocation. It MUST honour ctx and return a
// non-nil error on failure (the loop surfaces it to the model as a tool error so
// it can self-correct or explain).
type Executor func(ctx context.Context, req Request) (Result, error)

// Tool is one registered tool.
type Tool struct {
	// Name is the wire-level tool identifier the model emits (e.g. "save_note").
	Name string
	// Description is the natural-language description the model reads.
	Description string
	// InputSchema is a JSON Schema object describing the tool's input.
	InputSchema map[string]any
	// Permission is the permission a caller must hold for the loop to offer
	// this tool, on a turn that carries the caller's resolved permissions.
	// Empty: any caller allowed to write may use it (a read or external tool:
	// any caller).
	Permission string
	// Kind is a mutation (the default), a read tool or an external tool.
	Kind Kind
	// Personal marks a tool that reads or writes only the CALLER's own data
	// (their bots' memory, their schedules), never the project's. It is
	// offered to every caller, a viewer too, because what it touches is
	// theirs; Permission still applies when set. Such a tool MUST resolve
	// whose data it touches from the turn's stored owner, never from
	// Request.CallerSub, which is attribution only. Pair it with Offered so
	// it appears only where it belongs.
	Personal bool
	// Offered, when set, decides per turn whether the tool is offered at all
	// (e.g. only in a conversation that has attached files). It is asked once
	// at the start of a turn and must be cheap. Nil: always.
	Offered func(ctx context.Context, t Turn) bool
	// Prompt, when set, returns text added to the system prompt of a turn the
	// tool is offered on: what the tool can work with this turn (the names of
	// the attached files), never content a user supplied beyond that. Asked
	// once at the start of the turn.
	Prompt func(ctx context.Context, t Turn) string
	// Run executes the tool.
	Run Executor
}

var (
	mu       sync.RWMutex
	registry = map[string]Tool{}
)

// RegisterTool adds a tool. Plugins call this from init(). Empty name,
// nil Run, or a duplicate name panics — these are programmer errors at startup.
func RegisterTool(t Tool) {
	if t.Name == "" {
		panic("askmutation: RegisterTool called with empty name")
	}
	if t.Run == nil {
		panic(fmt.Sprintf("askmutation: RegisterTool %q called with nil Run", t.Name))
	}
	if t.Kind != KindMutation && t.Kind != KindRead && t.Kind != KindExternal {
		panic(fmt.Sprintf("askmutation: RegisterTool %q has unknown kind %q", t.Name, t.Kind))
	}
	mu.Lock()
	defer mu.Unlock()
	if _, exists := registry[t.Name]; exists {
		panic(fmt.Sprintf("askmutation: tool %q already registered", t.Name))
	}
	registry[t.Name] = t
}

// Tools returns the registered mutation tools in deterministic name order (so a
// provider's prompt-cache stays warm across requests).
func Tools() []Tool {
	mu.RLock()
	defer mu.RUnlock()
	names := make([]string, 0, len(registry))
	for n := range registry {
		names = append(names, n)
	}
	sort.Strings(names)
	out := make([]Tool, 0, len(names))
	for _, n := range names {
		out = append(out, registry[n])
	}
	return out
}

// ResetForTest clears the registry. Test-only; production code MUST NOT call it.
func ResetForTest() {
	mu.Lock()
	defer mu.Unlock()
	registry = map[string]Tool{}
}
