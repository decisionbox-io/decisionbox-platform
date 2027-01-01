package handler

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	goauth "github.com/decisionbox-io/decisionbox/libs/go-common/auth"
	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	gosecrets "github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	gosources "github.com/decisionbox-io/decisionbox/libs/go-common/sources"
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"github.com/google/uuid"
)

// askKnowledgeTopK is the maximum number of project knowledge source chunks
// to include in /ask responses. Tuned to give the LLM broad context while
// staying well within typical context windows.
const (
	askKnowledgeTopK     = 8
	askKnowledgeMinScore = 0.4
	// askKnowledgeTimeout caps knowledge-source retrieval (embedding + vector
	// search) so a slow provider cannot stall the /ask handler indefinitely.
	// Mirrors the agent's knowledgeMaxRetrievalPerPhase.
	askKnowledgeTimeout = 3 * time.Second
)

// SearchHandler handles semantic search endpoints.
type SearchHandler struct {
	projectRepo    database.ProjectRepo
	insightRepo    database.InsightRepo
	recRepo        database.RecommendationRepo
	historyRepo    database.SearchHistoryRepo
	sessionRepo    database.AskSessionRepo
	secretProvider gosecrets.Provider
	vectorStore    vectorstore.Provider // nil if Qdrant not configured
}

func NewSearchHandler(
	projectRepo database.ProjectRepo,
	insightRepo database.InsightRepo,
	recRepo database.RecommendationRepo,
	historyRepo database.SearchHistoryRepo,
	sessionRepo database.AskSessionRepo,
	secretProvider gosecrets.Provider,
	vectorStore vectorstore.Provider,
) *SearchHandler {
	return &SearchHandler{
		projectRepo:    projectRepo,
		insightRepo:    insightRepo,
		recRepo:        recRepo,
		historyRepo:    historyRepo,
		sessionRepo:    sessionRepo,
		secretProvider: secretProvider,
		vectorStore:    vectorStore,
	}
}

type searchRequest struct {
	Query    string        `json:"query"`
	Types    []string      `json:"types,omitempty"`
	Limit    int           `json:"limit,omitempty"`
	MinScore float64       `json:"min_score,omitempty"`
	Filters  searchFilters `json:"filters,omitempty"`
}

type searchFilters struct {
	Severity     string `json:"severity,omitempty"`
	AnalysisArea string `json:"analysis_area,omitempty"`
}

type searchResponse struct {
	Results        []searchResultItem `json:"results"`
	EmbeddingModel string             `json:"embedding_model"`
}

type searchResultItem struct {
	ID           string  `json:"id"`
	Type         string  `json:"type"`
	Score        float64 `json:"score"`
	Name         string  `json:"name"`
	Description  string  `json:"description"`
	Severity     string  `json:"severity,omitempty"`
	AnalysisArea string  `json:"analysis_area,omitempty"`
	DiscoveryID  string  `json:"discovery_id"`
	DiscoveredAt string  `json:"discovered_at,omitempty"`
	ProjectID    string  `json:"project_id,omitempty"`
	ProjectName  string  `json:"project_name,omitempty"`
	// Validation carries the trimmed validation verdict so list surfaces
	// (search, cross-project search) can render the status badge inline,
	// matching the insights list and discovery results. Nil when the doc
	// was never validated or for non-validatable result types (e.g.
	// knowledge source chunks). See searchValidationSummary for why this
	// is not the full verifier/refuter payload.
	Validation *searchValidationSummary `json:"validation,omitempty"`
	// DuplicateOf and SimilarityScore are the duplicate check's marks,
	// carried for the same reason Validation is: search is a reading
	// surface. A restatement and the row it restates embed almost
	// identically, so one query returns BOTH, adjacent — and without these
	// the list that hides restatements everywhere else shows this pair as
	// two findings. Empty on a canonical document and on result types the
	// check does not mark.
	DuplicateOf     string  `json:"duplicate_of,omitempty"`
	SimilarityScore float64 `json:"similarity_score,omitempty"`
}

// searchValidationSummary is the trimmed validation verdict returned on
// list/search surfaces. The list UI renders only the verdict badge, so
// we expose just the canonical combined status (and the legacy status
// as a fallback) — never the full verifier/refuter payload (claim
// verdicts, evidence rows, SQL, token metadata), which would bloat
// broad search responses and leak raw validation evidence.
type searchValidationSummary struct {
	Combined string `json:"combined,omitempty"`
	Status   string `json:"status,omitempty"`
}

// validationSummary trims a full InsightValidation down to the fields
// the badge needs. Returns nil when there is no verdict to show so the
// field is omitted and the client falls back to its neutral state.
func validationSummary(v *commonmodels.InsightValidation) *searchValidationSummary {
	if v == nil || (v.Combined == "" && v.Status == "") {
		return nil
	}
	return &searchValidationSummary{
		Combined: string(v.Combined),
		Status:   v.Status,
	}
}

// Search performs project-scoped semantic search.
// POST /api/v1/projects/{id}/search
func (h *SearchHandler) Search(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	if projectID == "" {
		writeError(w, http.StatusBadRequest, "project ID is required")
		return
	}

	if h.vectorStore == nil {
		writeError(w, http.StatusServiceUnavailable, "vector search is not configured (QDRANT_URL not set)")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 40<<20) // 40 MB limit

	var req searchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Query == "" {
		writeError(w, http.StatusBadRequest, "query is required")
		return
	}
	if req.Limit <= 0 {
		req.Limit = 10
	}
	if req.Limit > 100 {
		req.Limit = 100
	}

	ctx := r.Context()

	// Load project to get embedding config
	project, err := h.projectRepo.GetByID(ctx, projectID)
	if err != nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	if project.Embedding.Provider == "" {
		writeError(w, http.StatusBadRequest, "embedding provider not configured for this project")
		return
	}

	// Create embedding provider for this project
	embProvider, err := h.createEmbeddingProvider(ctx, project.Embedding.Provider, project.Embedding.Model, projectID, project.Embedding.Config)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create embedding provider")
		return
	}

	// Embed the query
	vectors, err := embProvider.Embed(ctx, []string{req.Query})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to embed query")
		return
	}

	// Search Qdrant
	searchResults, err := h.vectorStore.Search(ctx, vectors[0], vectorstore.SearchOpts{
		ProjectIDs:     []string{projectID},
		Types:          req.Types,
		EmbeddingModel: embProvider.ModelName(),
		Severity:       req.Filters.Severity,
		AnalysisArea:   req.Filters.AnalysisArea,
		Limit:          req.Limit,
		MinScore:       req.MinScore,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "search failed")
		return
	}

	// Fetch full documents from MongoDB and build response
	items := h.enrichResults(ctx, searchResults)

	// The history row belongs to the caller. Resolve them here, because the
	// background context below does not carry the principal.
	uid, ok := userID(r)
	if !ok {
		uid = goauth.AnonymousSubject
	}

	// Save search history (fire and forget — background context so it survives request cancellation)
	bgCtx, bgCancel := context.WithTimeout(context.Background(), 5*time.Second)
	go func() {
		defer bgCancel()
		h.saveSearchHistory(bgCtx, projectID, uid, req, items)
	}()

	writeJSON(w, http.StatusOK, searchResponse{
		Results:        items,
		EmbeddingModel: embProvider.ModelName(),
	})
}

// createEmbeddingProvider creates an embedding provider for a project.
func (h *SearchHandler) createEmbeddingProvider(ctx context.Context, providerName, model, projectID string, projectConfig map[string]string) (goembedding.Provider, error) {
	return newProjectEmbeddingProvider(ctx, h.secretProvider, projectID, providerName, model, projectConfig)
}

// newProjectEmbeddingProvider builds an embedding provider for a project's
// configured embedding model — shared by the semantic-search path and the
// schema editor (blurb re-embedding). The projectConfig map carries
// non-credential provider settings the dashboard saved (auth_method,
// project_id, location, region, role_arn, …); the agent's
// initEmbeddingProvider does the same merge for the indexing path so search /
// ask / edit all see the identical factory wiring.
func newProjectEmbeddingProvider(ctx context.Context, secrets gosecrets.Provider, projectID, providerName, model string, projectConfig map[string]string) (goembedding.Provider, error) {
	cfg := goembedding.ProviderConfig{
		"model": model,
	}
	for k, v := range projectConfig {
		cfg[k] = v
	}
	// Per-project secret wins, else the EMBEDDING_API_KEY env fallback:
	// managed-inference gateway mode stores no per-project AI secret, so
	// this API-side path (which embeds text) must reach the gateway via env or
	// it would build a credential-less provider and fail. The resolution order
	// lives in gosecrets.ResolveCredential, shared with the agent and the
	// enterprise plugins.
	cred, _, _ := gosecrets.ResolveCredential(ctx, secrets, projectID, "embedding-credentials", "EMBEDDING_API_KEY")
	if cred != "" {
		cfg["credentials_json"] = cred
	}
	return goembedding.NewProvider(providerName, cfg)
}

// enrichResults fetches full documents from MongoDB for each search result.
func (h *SearchHandler) enrichResults(ctx context.Context, results []vectorstore.SearchResult) []searchResultItem {
	items := make([]searchResultItem, 0, len(results))

	for _, sr := range results {
		docType, _ := sr.Payload["type"].(string)

		item := searchResultItem{
			ID:    sr.ID,
			Type:  docType,
			Score: sr.Score,
		}

		switch docType {
		case "insight":
			if ins, err := h.insightRepo.GetByID(ctx, sr.ID); err == nil {
				item.Name = ins.Name
				item.Description = ins.Description
				item.Severity = ins.Severity
				item.AnalysisArea = ins.AnalysisArea
				item.DiscoveryID = ins.DiscoveryID
				item.DiscoveredAt = ins.DiscoveredAt.Format(time.RFC3339)
				item.ProjectID = ins.ProjectID
				item.Validation = validationSummary(ins.Validation)
				item.DuplicateOf = ins.DuplicateOf
				item.SimilarityScore = ins.SimilarityScore
			}
		case "recommendation":
			if rec, err := h.recRepo.GetByID(ctx, sr.ID); err == nil {
				item.Name = rec.Title
				item.Description = rec.Description
				item.DiscoveryID = rec.DiscoveryID
				item.ProjectID = rec.ProjectID
				item.Validation = validationSummary(rec.Validation)
				item.DuplicateOf = rec.DuplicateOf
				item.SimilarityScore = rec.SimilarityScore
			}
		}

		// Fall back to vector payload for discovery_id if MongoDB document didn't have it
		if item.DiscoveryID == "" {
			if did, ok := sr.Payload["discovery_id"].(string); ok {
				item.DiscoveryID = did
			}
		}

		items = append(items, item)
	}

	return items
}

// hydrateSeed resolves the "Ask about this" seed for a new conversation into the
// persisted session seed. It reads the insight / recommendation and verifies it
// belongs to projectID (InsightRepo.GetByID / RecommendationRepo.GetByID are not
// project-scoped, so a client-supplied id from another project must be rejected).
// Falls back to the client-supplied text only when the id can't be resolved.
// Returns nil when there is nothing to ground on.
func (h *SearchHandler) hydrateSeed(ctx context.Context, projectID string, in *seedContextReq) *commonmodels.AskSessionSeed {
	if in == nil || in.ID == "" {
		return nil
	}
	kind := in.Type
	if kind != "insight" && kind != "recommendation" {
		return nil
	}
	seed := &commonmodels.AskSessionSeed{Type: kind, ID: in.ID}
	switch kind {
	case "insight":
		if ins, err := h.insightRepo.GetByID(ctx, in.ID); err == nil && ins != nil && ins.ProjectID == projectID {
			seed.Label = ins.Name
			seed.Text = boundedSeedText(ins.Description, askSeedTextCap)
			return seed
		}
	case "recommendation":
		if rec, err := h.recRepo.GetByID(ctx, in.ID); err == nil && rec != nil && rec.ProjectID == projectID {
			seed.Label = rec.Title
			seed.Text = boundedSeedText(rec.Description, askSeedTextCap)
			return seed
		}
	}
	// Unresolved id (unknown / wrong project). We do NOT fall back to any
	// client-supplied text — that would let a forged id inject text into the
	// prompt. No verified entity → no seed.
	return nil
}

// boundedSeedText trims and rune-caps seed text.
func boundedSeedText(s string, limit int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > limit {
		return string(r[:limit]) + "…"
	}
	return s
}

// saveSearchHistory records the search, owned by uid, for analytics.
func (h *SearchHandler) saveSearchHistory(ctx context.Context, projectID, uid string, req searchRequest, items []searchResultItem) {
	topIDs := make([]string, 0, len(items))
	for i, item := range items {
		if i >= 5 {
			break
		}
		topIDs = append(topIDs, item.ID)
	}

	var topScore float64
	if len(items) > 0 {
		topScore = items[0].Score
	}

	entry := &commonmodels.SearchHistory{
		ID:             uuid.New().String(),
		UserID:         uid,
		ProjectID:      projectID,
		Query:          req.Query,
		Type:           "search",
		ResultsCount:   len(items),
		TopResultIDs:   topIDs,
		TopResultScore: topScore,
		CreatedAt:      time.Now(),
	}

	if err := h.historyRepo.Save(ctx, entry); err != nil {
		apilog.WithError(err).Warn("Failed to save search history")
	}
}

// crossSearchRequest is the request body for cross-project search.
type crossSearchRequest struct {
	Query          string   `json:"query"`
	EmbeddingModel string   `json:"embedding_model"`
	Types          []string `json:"types,omitempty"`
	Limit          int      `json:"limit,omitempty"`
	MinScore       float64  `json:"min_score,omitempty"`
}

type crossSearchResponse struct {
	Results          []searchResultItem `json:"results"`
	ProjectsSearched int                `json:"projects_searched"`
	ProjectsExcluded int                `json:"projects_excluded"`
	ExcludedReason   string             `json:"excluded_reason,omitempty"`
}

// CrossProjectSearch performs search across all projects using the same embedding model.
// POST /api/v1/search
func (h *SearchHandler) CrossProjectSearch(w http.ResponseWriter, r *http.Request) {
	if h.vectorStore == nil {
		writeError(w, http.StatusServiceUnavailable, "vector search is not configured")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 40<<20) // 40 MB limit

	var req crossSearchRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Query == "" {
		writeError(w, http.StatusBadRequest, "query is required")
		return
	}
	if req.EmbeddingModel == "" {
		writeError(w, http.StatusBadRequest, "embedding_model is required for cross-project search")
		return
	}
	if req.Limit <= 0 {
		req.Limit = 20
	}
	if req.Limit > 200 {
		req.Limit = 200
	}

	ctx := r.Context()

	// List all projects
	allProjects, err := h.projectRepo.List(ctx, 1000, 0)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list projects")
		return
	}

	// Filter projects by embedding model
	var matchingIDs []string
	excluded := 0
	for _, p := range allProjects {
		if p.Embedding.Model == req.EmbeddingModel {
			matchingIDs = append(matchingIDs, p.ID)
		} else if p.Embedding.Provider != "" {
			excluded++
		}
	}

	if len(matchingIDs) == 0 {
		writeJSON(w, http.StatusOK, crossSearchResponse{
			Results:          []searchResultItem{},
			ProjectsExcluded: excluded,
			ExcludedReason:   "different embedding model",
		})
		return
	}

	// Find a project with a valid embedding provider to embed the query
	var embProvider goembedding.Provider
	for _, p := range allProjects {
		if p.Embedding.Model == req.EmbeddingModel && p.Embedding.Provider != "" {
			embProvider, err = h.createEmbeddingProvider(ctx, p.Embedding.Provider, req.EmbeddingModel, p.ID, p.Embedding.Config)
			if err == nil {
				break
			}
		}
	}
	if embProvider == nil {
		writeError(w, http.StatusInternalServerError, "failed to create embedding provider")
		return
	}

	vectors, err := embProvider.Embed(ctx, []string{req.Query})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to embed query")
		return
	}

	results, err := h.vectorStore.Search(ctx, vectors[0], vectorstore.SearchOpts{
		ProjectIDs:     matchingIDs,
		Types:          req.Types,
		EmbeddingModel: req.EmbeddingModel,
		Limit:          req.Limit,
		MinScore:       req.MinScore,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "search failed")
		return
	}

	items := h.enrichResults(ctx, results)

	// Enrich with project names
	projectNames := make(map[string]string)
	for _, p := range allProjects {
		projectNames[p.ID] = p.Name
	}
	for i := range items {
		items[i].ProjectName = projectNames[items[i].ProjectID]
	}

	writeJSON(w, http.StatusOK, crossSearchResponse{
		Results:          items,
		ProjectsSearched: len(matchingIDs),
		ProjectsExcluded: excluded,
		ExcludedReason:   "different embedding model",
	})
}

// askRequest is the request body for RAG Q&A.
type askRequest struct {
	Question  string `json:"question"`
	Limit     int    `json:"limit,omitempty"`
	SessionID string `json:"session_id,omitempty"` // existing session for multi-turn; empty = new session
	// SeedContext anchors a NEW conversation to one insight / recommendation the
	// user launched "Ask about this" from. Honored only when creating a session
	// (a follow-up reuses the seed persisted on the session). Grounding text is
	// hydrated server-side by {Type,ID} scoped to the project. nil = generic chat.
	SeedContext *seedContextReq `json:"seed_context,omitempty"`
}

// seedContextReq is the client seed reference: only the entity kind + id. The
// grounding text is always hydrated server-side, so a forged id can never inject
// client-supplied text into the prompt.
type seedContextReq struct {
	Type string `json:"type"` // "insight" | "recommendation"
	ID   string `json:"id"`
}

// askSeedTextCap bounds the hydrated seed text fed into the prompt / persisted
// on the session so a long description can't dominate the context window.
const askSeedTextCap = 800

type askResponse struct {
	Answer       string             `json:"answer"`
	Sources      []searchResultItem `json:"sources"`
	Model        string             `json:"model"`
	SessionID    string             `json:"session_id"`
	InputTokens  int                `json:"input_tokens,omitempty"`
	OutputTokens int                `json:"output_tokens,omitempty"`
}

// Ask performs RAG Q&A: search + LLM synthesis.
// POST /api/v1/projects/{id}/ask
func (h *SearchHandler) Ask(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	if projectID == "" {
		writeError(w, http.StatusBadRequest, "project ID is required")
		return
	}

	// A conversation belongs to the person who had it, so the caller has to be
	// resolvable before one is started or continued. With the NoAuth provider
	// this is "anonymous"; with a real provider it is the principal's subject.
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	if h.vectorStore == nil {
		writeError(w, http.StatusServiceUnavailable, "vector search is not configured")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 40<<20) // 40 MB limit

	var req askRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Question == "" {
		writeError(w, http.StatusBadRequest, "question is required")
		return
	}
	if req.Limit <= 0 {
		req.Limit = 5
	}
	if req.Limit > 100 {
		req.Limit = 100
	}

	ctx := r.Context()

	project, err := h.projectRepo.GetByID(ctx, projectID)
	if err != nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	if project.Embedding.Provider == "" {
		writeErrorCode(w, http.StatusPreconditionFailed,
			ErrCodeEmbeddingNotConfigured,
			"embedding provider not configured for this project",
			"")
		return
	}

	// Gate /ask on schema-index readiness (plan §8.6 — same contract as
	// POST /discover). Empty status is treated as pre-migration and the
	// user is pointed at /reindex to unblock. Pending/indexing returns
	// 409 so the dashboard can surface the banner without a toast; the
	// client polls /schema-index/status for the next state.
	switch project.SchemaIndexStatus {
	case models.SchemaIndexStatusReady:
		// ok — proceed
	case models.SchemaIndexStatusPendingIndexing, models.SchemaIndexStatusIndexing:
		writeError(w, http.StatusConflict, "schema index is not ready yet — poll /api/v1/projects/"+projectID+"/schema-index/status")
		return
	case models.SchemaIndexStatusNeedsReindex:
		// The schema cache / vector index has been invalidated (config drift, a
		// cache clear, or a re-index in mid-cleanup). Ask reads the schema cache
		// + Qdrant directly, so it must not run against an emptied/stale index —
		// same holding state the discovery gate honours.
		writeError(w, http.StatusConflict, "schema index needs a re-index — trigger POST /api/v1/projects/"+projectID+"/reindex first")
		return
	case models.SchemaIndexStatusFailed:
		writeError(w, http.StatusConflict, "schema indexing failed: "+project.SchemaIndexError+" — click Retry indexing in project settings")
		return
	case "":
		// Pre-migration project — skipped by the bootstrap sweep because
		// the migration worker only runs on startup, or because this
		// instance hasn't rebooted since shipping the feature. Users can
		// unblock with POST /reindex.
		writeError(w, http.StatusConflict, "project has not been indexed yet — trigger POST /api/v1/projects/"+projectID+"/reindex first")
		return
	}

	// Embed the question
	embProvider, err := h.createEmbeddingProvider(ctx, project.Embedding.Provider, project.Embedding.Model, projectID, project.Embedding.Config)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create embedding provider")
		return
	}

	vectors, err := embProvider.Embed(ctx, []string{req.Question})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to embed question")
		return
	}

	// Search for relevant context
	searchResults, err := h.vectorStore.Search(ctx, vectors[0], vectorstore.SearchOpts{
		ProjectIDs:     []string{projectID},
		EmbeddingModel: embProvider.ModelName(),
		Limit:          req.Limit,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "context search failed")
		return
	}

	insights := h.enrichResults(ctx, searchResults)

	// Retrieve project knowledge source chunks (no-op without enterprise plugin
	// or when no sources are indexed). Use top-K=8 to give the LLM broad context.
	retrieveCtx, cancelRetrieve := context.WithTimeout(ctx, askKnowledgeTimeout)
	knowledgeChunks, knowledgeErr := gosources.GetProvider().RetrieveContext(retrieveCtx, projectID, req.Question, gosources.RetrieveOpts{
		Limit:    askKnowledgeTopK,
		MinScore: askKnowledgeMinScore,
	})
	cancelRetrieve()
	if knowledgeErr != nil {
		apilog.WithError(knowledgeErr).Warn("Knowledge source retrieval failed for /ask; continuing without source context")
		knowledgeChunks = nil
	}

	// Resolve the conversation seed up front (before the no-context gate): a new
	// session hydrates it from the request; an existing session carries its
	// persisted seed. A verified seed is itself context, so a seeded "Ask about
	// this" is answered even when vector/knowledge search returns nothing — e.g.
	// a terse follow-up ("why?") or an item that isn't indexed yet. priorSession
	// is reused for the history walk below so the session is loaded once.
	var seed *commonmodels.AskSessionSeed
	var priorSession *commonmodels.AskSession
	if req.SessionID != "" {
		// Owner-scoped: a session in another project, or one belonging to someone
		// else, is not found rather than refused, so the id cannot be probed. It
		// also closes a quieter hole — a lookup that failed used to fall through
		// and append this turn to whatever id was sent.
		priorSession, err = h.sessionRepo.GetByID(ctx, projectID, uid, req.SessionID)
		if err != nil {
			writeError(w, http.StatusNotFound, "session not found")
			return
		}
		seed = priorSession.SeedContext
	} else {
		seed = h.hydrateSeed(ctx, projectID, req.SeedContext)
	}

	// Resolve the `ask` layer: every model id, window and budget below is
	// this layer's, not the project's analysis model.
	//
	// Placed after the session lookup so an unconfigured project does not
	// answer "configure your models" to a request whose real problem is a
	// session that is not the caller's — the 404 is the more accurate reply
	// and was the contract before this gate existed.
	askSpec, err := layerSpecForRequest(project, llmlayer.LayerAsk)
	if err != nil {
		msg := "LLM provider not configured for this project"
		if llmlayer.IsNotConfigured(err) {
			msg = llmlayer.ErrLLMNotConfigured.Error()
		}
		writeErrorCode(w, http.StatusPreconditionFailed, ErrCodeLLMNotConfigured, msg, err.Error())
		return
	}

	if len(insights) == 0 && len(knowledgeChunks) == 0 && seed == nil {
		writeJSON(w, http.StatusOK, askResponse{
			Answer:    "No relevant insights or knowledge sources found for this question. Try running a discovery first, attaching documents in Knowledge Sources, or rephrasing your question.",
			Sources:   []searchResultItem{},
			Model:     askSpec.Model,
			SessionID: req.SessionID,
		})
		return
	}

	// Output language is driven by Project.Language (Empty falls back to
	// "English" via EffectiveLanguage). The directive is explicit so the
	// model translates context that may already be in another language
	// rather than mirroring it. Technical fields (citation markers,
	// SQL/identifiers if any leak into context) stay in English.
	systemPrompt := fmt.Sprintf(
		"You are a data analyst assistant for DecisionBox. Answer questions using the provided insights, recommendations, and project knowledge sources. "+
			"Cite insights and recommendations as [1], [2], etc. Cite knowledge sources as [s1], [s2], etc. "+
			"If the provided context doesn't contain enough information, say so. "+
			"Write your answer in %s. The retrieved context may be in a different language — translate as needed and do not mirror it. "+
			"Keep technical tokens (SQL, column names, identifiers, citation markers) in English.",
		project.EffectiveLanguage(),
	)

	llmProvider, _, err := llmlayer.BuildProvider(ctx, h.secretProvider, projectID, askSpec, llmlayer.BuildOptions{})
	if err != nil {
		writeErrorCode(w, http.StatusPreconditionFailed,
			ErrCodeLLMNotConfigured,
			"LLM provider not configured for this project",
			err.Error())
		return
	}

	// Token-aware prompt assembly. The budget walk uses
	// gollm.ApproximateCounter throughout (rune/4) for two reasons:
	//
	//  1. Trim/shrink decisions touch every history pair, every RAG
	//     shrink iteration, and the assembled prompt — call counts
	//     scale with session size. With an exact counter that makes
	//     a network round-trip (Anthropic /count_tokens, Vertex
	//     :countTokens), the per-Ask latency would balloon by
	//     20–100×.
	//  2. The 15% approximate-tier safety margin is wide enough to
	//     absorb rune/4's drift on every prompt shape we've seen
	//     (English, code, CJK, mixed).
	//
	// We then do ONE exact verification on the assembled request
	// (system + history + prompt) via the provider's
	// TokenCounterProvider (Claude /count_tokens, OpenAI tiktoken,
	// Vertex Gemini :countTokens, …). If exact reveals an overflow
	// the approximate walk missed, the gate returns 413. If the
	// provider has no exact counter (Bedrock, Ollama, …), the
	// approximate walk's 15% margin is the safety net.
	counter := gollm.ApproximateCounter{}
	// EffectiveInputWindow respects per-deployment overrides (Ollama's
	// num_ctx) so the budgeter trims to the operator-chosen window
	// instead of letting the request hit the server's Truncate=false
	// guard with an oversize prompt.
	modelMaxInput := gollm.GetEffectiveInputWindow(askSpec.Provider, askSpec.Model, askSpec.Config)
	// The ask LAYER's own output ceiling, when it is lower than what Ask
	// reserves. Without this, a row configured with max_output_tokens=512
	// still asked for 2,048 — the control did nothing, and a model that
	// really is capped there rejects the request. The same number budgets
	// the prompt, so the two cannot disagree.
	askOutput := askLayerOutputTokens(askSpec)
	budget := gollm.NewBudget(modelMaxInput, askOutput, askReservedSystemTokens, false)

	questionTokens, _ := counter.Count(ctx, req.Question)
	available := budget.Available() - questionTokens
	if available <= 0 {
		writeErrorCode(w, http.StatusRequestEntityTooLarge,
			ErrCodeContextOverflow,
			"the question alone exceeds this model's input window",
			fmt.Sprintf("model=%s window=%d question_tokens=%d",
				askSpec.Model, modelMaxInput, questionTokens))
		return
	}

	// Knowledge section is fixed for this turn (the retriever already
	// chose top-K), so count it once and have the RAG shrink loop
	// account for it as a fixed cost. Otherwise a project with
	// large knowledge sources could pass the per-RAG budget but still
	// overflow once knowledge is added.
	knowledgeSection := gosources.FormatPromptSection(knowledgeChunks)
	knowledgeTokens, _ := counter.Count(ctx, knowledgeSection)

	ragBudget := available - knowledgeTokens
	contextStr, ragTokens, keptInsights, _ := fitRAGContext(ctx, counter, insights, ragBudget)

	// If RAG context + knowledge still overflows even at the
	// askMinRAGItems floor, surface a typed 413 rather than letting
	// the provider 4xx with a generic message.
	if ragTokens+knowledgeTokens > available && keptInsights <= askMinRAGItems {
		writeErrorCode(w, http.StatusRequestEntityTooLarge,
			ErrCodeContextOverflow,
			"retrieved context plus this question exceeds the model's input window",
			fmt.Sprintf("model=%s window=%d question=%d rag=%d knowledge=%d",
				askSpec.Model, modelMaxInput, questionTokens, ragTokens, knowledgeTokens))
		return
	}

	prompt := fmt.Sprintf("Context from %d relevant insights/recommendations:\n\n%s\n\n%s\nQuestion: %s", keptInsights, contextStr, knowledgeSection, req.Question)
	promptTokens, _ := counter.Count(ctx, prompt)

	// The earlier "rag + knowledge > available" check counts the raw
	// citation + chunk bodies but not the wrapping prompt scaffolding
	// ("Context from N relevant insights/recommendations:\n\n…
	// Question: …"). On tight budgets that wrapper can be the
	// difference between fitting and overflowing, so we surface the
	// 413 here rather than letting the provider 4xx.
	if promptTokens > budget.Available() {
		writeErrorCode(w, http.StatusRequestEntityTooLarge,
			ErrCodeContextOverflow,
			"the assembled question + retrieved context exceeds this model's input window",
			fmt.Sprintf("model=%s window=%d prompt_tokens=%d available=%d",
				askSpec.Model, modelMaxInput, promptTokens, budget.Available()))
		return
	}

	// Budget remaining for history = Available - prompt-shaped tokens.
	// The prompt already includes the question + RAG + knowledge; we
	// don't double-count.
	historyBudget := budget.Available() - promptTokens

	// Build messages with conversation history from session for
	// multi-turn context. The walk drops oldest pairs first; the
	// current user prompt always rides at the end.
	var messages []gollm.Message
	// priorSession was loaded once above (to resolve the seed before the
	// no-context gate); reuse it for the conversation history so a follow-up
	// keeps multi-turn context without a second read.
	if priorSession != nil {
		trimmed, _ := trimMessagesByTokens(ctx, priorSession.Messages, counter, historyBudget)
		messages = append(messages, trimmed...)
	}
	messages = append(messages, gollm.Message{Role: "user", Content: prompt})

	// Anchor the answer on the seeded insight / recommendation, if any. Appended
	// after the token budget is computed; the exact-fit verification below uses
	// this final system prompt, so a (bounded) overflow still surfaces as a 413.
	systemPrompt += seed.PromptBlock()

	// Single exact verification on the fully assembled request.
	// Catches the rare case where the approximate walk under-counted
	// enough to slip past the budget but exact reveals an actual
	// overflow. Provider exact counter not available, transient
	// upstream error, or context-cancelled → silently fall through
	// and let provider report any overflow as a typed 413 via
	// classifyLLMError below.
	if overflow, ok := verifyExactPromptFits(ctx, llmProvider, askSpec.Model, systemPrompt, messages, modelMaxInput, askOutput); ok && overflow != nil {
		writeErrorCode(w, http.StatusRequestEntityTooLarge,
			ErrCodeContextOverflow,
			"the assembled prompt exceeds the model's input window (verified via exact counter)",
			overflow.Error())
		return
	}

	// Temperature omitted: Bedrock + direct Anthropic reject the field
	// on Opus 4.x extended-thinking models. Synthesis already grounds the
	// answer in cited insights/recommendations + knowledge chunks, so the
	// model's default sampling is acceptable here.
	chatResp, err := llmProvider.Chat(ctx, gollm.ChatRequest{
		Model:        askSpec.Model,
		SystemPrompt: systemPrompt,
		Messages:     messages,
		MaxTokens:    askOutput,
		// Reasoning is requested PER CALL. Putting reasoning_enabled in the
		// provider config does not ask for it — Ollama reads this field to
		// set `think` — so without this the per-layer control was inert on
		// the one layer a user is most likely to set it on.
		ReasoningEffort: askReasoningEffort(askSpec),
	})
	if err != nil {
		status, code, msg, details := classifyLLMError(err)
		writeErrorCode(w, status, code, msg, details)
		return
	}

	// Build session message — include both insight/recommendation citations
	// and knowledge source chunks so the session record reflects everything
	// the answer was grounded on.
	sessionSources := make([]commonmodels.AskSessionSource, 0, len(insights)+len(knowledgeChunks))
	for _, s := range insights {
		sessionSources = append(sessionSources, commonmodels.AskSessionSource{
			ID: s.ID, Type: s.Type, Name: s.Name, Score: s.Score,
			Severity: s.Severity, AnalysisArea: s.AnalysisArea,
			Description: s.Description, DiscoveryID: s.DiscoveryID,
		})
	}
	for _, c := range knowledgeChunks {
		sessionSources = append(sessionSources, commonmodels.AskSessionSource{
			ID:          chunkCitationID(c),
			Type:        "source_chunk",
			Name:        c.SourceName,
			Score:       c.Score,
			Description: truncateForSession(c.Text),
		})
	}
	msg := commonmodels.AskSessionMessage{
		Question:     req.Question,
		Answer:       chatResp.Content,
		Sources:      sessionSources,
		Model:        chatResp.Model,
		InputTokens:  chatResp.Usage.InputTokens,
		OutputTokens: chatResp.Usage.OutputTokens,
		CreatedAt:    time.Now(),
	}

	// Create or append to session
	sessionID := req.SessionID
	if sessionID == "" {
		sessionID = uuid.New().String()
		session := &commonmodels.AskSession{
			ID:          sessionID,
			ProjectID:   projectID,
			UserID:      uid,
			Title:       req.Question,
			Messages:    []commonmodels.AskSessionMessage{msg},
			SeedContext: seed,
		}
		if err := h.sessionRepo.Create(ctx, session); err != nil {
			apilog.WithError(err).Warn("Failed to create ask session")
		}
	} else {
		if err := h.sessionRepo.AppendMessage(ctx, projectID, uid, sessionID, msg); err != nil {
			apilog.WithError(err).Warn("Failed to append to ask session")
		}
	}

	// Build response Sources: insight items first, then knowledge chunks
	// surfaced as searchResultItem so the dashboard can render both lists.
	respSources := make([]searchResultItem, 0, len(insights)+len(knowledgeChunks))
	respSources = append(respSources, insights...)
	for _, c := range knowledgeChunks {
		respSources = append(respSources, searchResultItem{
			ID:          chunkCitationID(c),
			Type:        "source_chunk",
			Score:       c.Score,
			Name:        c.SourceName,
			Description: truncateForSession(c.Text),
		})
	}

	writeJSON(w, http.StatusOK, askResponse{
		Answer:       chatResp.Content,
		Sources:      respSources,
		Model:        chatResp.Model,
		SessionID:    sessionID,
		InputTokens:  chatResp.Usage.InputTokens,
		OutputTokens: chatResp.Usage.OutputTokens,
	})
}

// truncateForSession trims chunk text to a reasonable size for storage and
// for display in citation lists. Full chunk text is not stored on the session
// record — the source itself is the authoritative copy. Truncation is by
// rune count to avoid splitting multi-byte UTF-8 runes (Portuguese, CJK, etc.).
func truncateForSession(s string) string {
	const max = 400
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

// chunkCitationID builds a stable, chunk-unique identifier for session storage
// and API responses. Multiple chunks from the same source would otherwise
// collide on SourceID when top-K retrieval returns more than one per document.
func chunkCitationID(c gosources.Chunk) string {
	return fmt.Sprintf("%s#%d", c.SourceID, c.Position)
}

// ListHistory returns recent search/ask queries for a project.
// GET /api/v1/projects/{id}/search/history?limit=20
func (h *SearchHandler) ListHistory(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	if projectID == "" {
		writeError(w, http.StatusBadRequest, "project ID is required")
		return
	}

	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			writeError(w, http.StatusBadRequest, "invalid limit parameter")
			return
		}
		limit = parsed
	}

	entries, err := h.historyRepo.ListByProject(r.Context(), projectID, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list search history")
		return
	}

	writeJSON(w, http.StatusOK, entries)
}

// ListAskSessions returns the caller's recent ask sessions for a project.
// GET /api/v1/projects/{id}/ask/sessions?limit=20
//
// The list is scoped to the caller: a conversation is per-user data, like a
// bookmark list. With the NoAuth provider every caller is the same principal, so
// this returns the whole project exactly as it did before.
func (h *SearchHandler) ListAskSessions(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	if projectID == "" {
		writeError(w, http.StatusBadRequest, "project ID is required")
		return
	}
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			writeError(w, http.StatusBadRequest, "invalid limit parameter")
			return
		}
		limit = parsed
	}

	// Optional filter: scope to sessions seeded from one insight / recommendation
	// ("previous conversations about this item"). Both params must be present and
	// the kind must be a known entity kind, else the filter is ignored.
	seedType := r.URL.Query().Get("seed_type")
	seedID := r.URL.Query().Get("seed_id")
	if seedType != "insight" && seedType != "recommendation" {
		seedType = ""
	}
	if seedType == "" || seedID == "" {
		seedType, seedID = "", ""
	}

	// Optional filter: the conversation surface. Absent means the Ask surface,
	// which is every session this route has ever returned, so no client
	// changes behaviour by not sending it. A session on another surface is
	// listed only when asked for by name — that is what keeps one surface's
	// history out of another's. An unrecognised value is a client bug and is
	// rejected rather than silently answered with the wrong list.
	surface := r.URL.Query().Get("surface")
	if !commonmodels.KnownAskSurface(surface) {
		writeError(w, http.StatusBadRequest, "invalid surface parameter")
		return
	}

	sessions, err := h.sessionRepo.ListByProject(r.Context(), projectID, uid, limit, seedType, seedID, surface)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list sessions")
		return
	}

	writeJSON(w, http.StatusOK, sessions)
}

// GetAskSession returns one of the caller's ask sessions, with all messages.
// GET /api/v1/projects/{id}/ask/sessions/{sessionId}
//
// A session in another project and one belonging to another user are both "not
// found" — the lookup key carries the owner, so there is nothing left to compare
// afterwards.
func (h *SearchHandler) GetAskSession(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	sessionID := r.PathValue("sessionId")
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "session ID is required")
		return
	}
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	session, err := h.sessionRepo.GetByID(r.Context(), projectID, uid, sessionID)
	if err != nil {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}

	writeJSON(w, http.StatusOK, session)
}

// DeleteAskSession deletes one of the caller's ask sessions.
// DELETE /api/v1/projects/{id}/ask/sessions/{sessionId}
//
// The owner is part of the delete key, so the delete is its own authorization:
// it matches a conversation only when the caller could read it. That is why the
// route no longer asks for the admin tier — a person may throw away their own
// conversation whatever their tier, and no tier lets them throw away anyone
// else's.
// maxSessionTitleRunes bounds a renamed conversation's title. Counted in
// runes, not bytes, so a title in a non-Latin script gets the same number of
// characters as an English one — and so truncation never splits a multi-byte
// character and leaves invalid UTF-8 in the document.
const maxSessionTitleRunes = 200

// maxSessionTitleBodyBytes caps the rename request body. A title is a few
// words, so anything near this is already a mistake; it exists so the route
// cannot be used to make the server read an arbitrarily large request.
const maxSessionTitleBodyBytes = 1 << 20 // 1 MiB

type renameAskSessionRequest struct {
	Title string `json:"title"`
}

// RenameAskSession renames a conversation.
//
// PATCH /api/v1/projects/{id}/ask/sessions/{sessionId}  body: {"title": "..."}
//
// Gated at "viewer" on the route because a user who can hold a conversation
// can name it; ownership is enforced by the repository's (project, owner, id)
// key, so a viewer cannot rename anyone else's. A session that is not the
// caller's reads as 404, not 403: the wrong tier is a 403, the wrong scope is
// a 404, and somebody else's conversation is scope.
func (h *SearchHandler) RenameAskSession(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	sessionID := r.PathValue("sessionId")
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "session ID is required")
		return
	}
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxSessionTitleBodyBytes)
	var req renameAskSessionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		writeError(w, http.StatusBadRequest, "title is required")
		return
	}
	if runes := []rune(title); len(runes) > maxSessionTitleRunes {
		title = string(runes[:maxSessionTitleRunes])
	}

	err := h.sessionRepo.UpdateTitle(r.Context(), projectID, uid, sessionID, title)
	if errors.Is(err, database.ErrAskSessionNotFound) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to rename session")
		return
	}

	// Echo the stored title rather than the submitted one: the client renders
	// what the server kept, so a truncated title shows up as truncated
	// instead of drifting from the document until the next reload.
	writeJSON(w, http.StatusOK, map[string]string{"id": sessionID, "title": title})
}

func (h *SearchHandler) DeleteAskSession(w http.ResponseWriter, r *http.Request) {
	projectID := r.PathValue("id")
	sessionID := r.PathValue("sessionId")
	if sessionID == "" {
		writeError(w, http.StatusBadRequest, "session ID is required")
		return
	}
	uid, ok := userID(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}

	err := h.sessionRepo.Delete(r.Context(), projectID, uid, sessionID)
	if errors.Is(err, database.ErrAskSessionNotFound) {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete session")
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}
