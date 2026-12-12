package agentplugin

import (
	"context"
	"sync"

	"github.com/decisionbox-io/decisionbox/libs/go-common/models"
)

// WebLookup answers discovery's outside-world actions, web_search and
// web_fetch: facts from the public web (a market figure, an exchange rate, the
// weather on a date) that a run can set beside what it found in the data.
//
// A build registers at most one. A build that registers none — the community
// build — never offers the actions: the exploration prompt does not list them,
// and a model that emits one anyway is told it is not available.
//
// What a lookup returns is an outside source, never evidence about the
// project's data; the engine records it on the step as such.
type WebLookup interface {
	// Offered reports whether a project's discovery may reach the web now.
	Offered(ctx context.Context, projectID string) bool
	// Search runs one web search for the run.
	Search(ctx context.Context, req WebRequest) (WebResponse, error)
	// Fetch reads one page for the run.
	Fetch(ctx context.Context, req WebRequest) (WebResponse, error)
}

// WebRequest is one outside-world action of a discovery run.
type WebRequest struct {
	ProjectID string
	RunID     string
	// Input is the query (Search) or the page URL (Fetch), as the model
	// wrote it.
	Input string
	// Observed is what the run has seen of the project's data so far. The
	// lookup refuses outbound text that repeats it.
	Observed []string
}

// WebResponse is what the model is shown, and the sources it rests on.
type WebResponse struct {
	Text    string
	Sources []models.WebSource
}

var (
	webMu     sync.RWMutex
	webLookup WebLookup
)

// RegisterWebLookup installs the build's web lookup. Called from init(); a
// second registration panics, like RegisterCorrelationProvider.
func RegisterWebLookup(w WebLookup) {
	webMu.Lock()
	defer webMu.Unlock()
	if w == nil {
		panic("agentplugin: RegisterWebLookup called with nil")
	}
	if webLookup != nil {
		panic("agentplugin: a web lookup is already registered")
	}
	webLookup = w
}

// GetWebLookup returns the registered web lookup, or nil when the build has
// none.
func GetWebLookup() WebLookup {
	webMu.RLock()
	defer webMu.RUnlock()
	return webLookup
}

// ResetWebLookupForTest clears the registration. Test-only.
func ResetWebLookupForTest() {
	webMu.Lock()
	defer webMu.Unlock()
	webLookup = nil
}
