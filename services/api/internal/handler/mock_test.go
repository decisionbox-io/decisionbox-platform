package handler

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"sync"
	"time"

	"github.com/decisionbox-io/decisionbox/services/api/database"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/models"
	"go.mongodb.org/mongo-driver/bson"
)

// Compile-time checks: mocks satisfy interfaces.
var (
	_ database.ProjectRepo      = (*mockProjectRepo)(nil)
	_ database.DiscoveryRepo    = (*mockDiscoveryRepo)(nil)
	_ database.RunRepo          = (*mockRunRepo)(nil)
	_ database.FeedbackRepo     = (*mockFeedbackRepo)(nil)
	_ database.PricingRepo      = (*mockPricingRepo)(nil)
	_ database.DomainPackRepo   = (*mockDomainPackRepo)(nil)
	_ runner.Runner             = (*mockRunner)(nil)
	_ ProjectRunSummaryProvider = (*mockRunSummaryProvider)(nil)
)

// mockRunSummaryProvider implements ProjectRunSummaryProvider for the
// project List/Get enrichment tests. It returns only the runs whose
// project IDs were requested (mirroring the aggregation's $in filter),
// or err when set so the best-effort path can be exercised.
type mockRunSummaryProvider struct {
	runs map[string]*models.DiscoveryRun
	err  error
}

func (m *mockRunSummaryProvider) LatestByProjects(_ context.Context, ids []string) (map[string]*models.DiscoveryRun, error) {
	if m.err != nil {
		return nil, m.err
	}
	out := make(map[string]*models.DiscoveryRun, len(ids))
	for _, id := range ids {
		if run, ok := m.runs[id]; ok {
			out[id] = run
		}
	}
	return out, nil
}

// mockProjectRepo implements database.ProjectRepo using an in-memory map.
type mockProjectRepo struct {
	mu       sync.Mutex
	projects map[string]*models.Project
	nextID   int

	createErr        error
	getErr           error
	listErr          error
	updateErr        error
	deleteErr        error
	deleteCascadeErr error
	setStatusErr     error
	beginReindexErr  error
	forceErr         error
	cascadeCalls     []string
}

func newMockProjectRepo() *mockProjectRepo {
	return &mockProjectRepo{
		projects: make(map[string]*models.Project),
	}
}

func (m *mockProjectRepo) Create(_ context.Context, p *models.Project) error {
	if m.createErr != nil {
		return m.createErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.nextID++
	p.ID = fmt.Sprintf("proj-%d", m.nextID)
	p.CreatedAt = time.Now()
	p.UpdatedAt = time.Now()
	// Default to "ready" on insert so existing discovery-trigger tests
	// don't need to set schema_index_status explicitly. Tests that care
	// about the pending_indexing → indexing → ready lifecycle (see
	// projects_test.go and schema_index_test.go) override this by
	// calling SetSchemaIndexStatus directly.
	if p.SchemaIndexStatus == "" {
		p.SchemaIndexStatus = models.SchemaIndexStatusReady
	}
	stored := *p
	m.projects[p.ID] = &stored
	return nil
}

func (m *mockProjectRepo) GetByID(_ context.Context, id string) (*models.Project, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok {
		return nil, nil
	}
	cp := *p
	return &cp, nil
}

func (m *mockProjectRepo) List(_ context.Context, limit, offset int) ([]*models.Project, error) {
	if m.listErr != nil {
		return nil, m.listErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var result []*models.Project
	for _, p := range m.projects {
		cp := *p
		result = append(result, &cp)
	}
	// Apply offset
	if offset > 0 && offset < len(result) {
		result = result[offset:]
	} else if offset >= len(result) {
		return []*models.Project{}, nil
	}
	// Apply limit
	if limit > 0 && limit < len(result) {
		result = result[:limit]
	}
	return result, nil
}

// UpdateProjectWrite mirrors the real repository's behaviours: the
// compare-and-set, the atomic increment, and the baseline diff that scopes a
// write to what its request changed. Modelling any of them as a plain write
// would let the handler tests pass while the guards they are about did
// nothing.
//
// The diff is modelled field-by-field through the same marshal the real one
// uses, so a field the request did not change keeps the STORED value rather
// than this request's copy of it.
func (m *mockProjectRepo) UpdateProjectWrite(ctx context.Context, id string, p *models.Project, opts database.ProjectWriteOptions) error {
	m.mu.Lock()
	stored, ok := m.projects[id]
	current := 0
	var snapshot models.Project
	if ok {
		current = stored.LLMConfigRevision
		snapshot = *stored
	}
	m.mu.Unlock()

	if ok && opts.ExpectLLMConfigRevision != nil && current != *opts.ExpectLLMConfigRevision {
		return database.ErrLLMConfigRevisionConflict
	}
	if ok && opts.Baseline != nil {
		merged, err := mergeUnchangedFromStored(p, opts.Baseline, &snapshot)
		if err != nil {
			return err
		}
		*p = *merged
	}
	if opts.AdvanceLLMConfigRevision {
		p.LLMConfigRevision = current + 1
	}
	return m.Update(ctx, id, p)
}

// mergeUnchangedFromStored rebuilds the project the write would produce: this
// request's value for every field it changed against its baseline, and the
// STORED value for every field it did not.
func mergeUnchangedFromStored(want, baseline, stored *models.Project) (*models.Project, error) {
	raw := func(v *models.Project) (map[string]interface{}, error) {
		b, err := bson.Marshal(v)
		if err != nil {
			return nil, err
		}
		var out map[string]interface{}
		return out, bson.Unmarshal(b, &out)
	}
	wantDoc, err := raw(want)
	if err != nil {
		return nil, err
	}
	baseDoc, err := raw(baseline)
	if err != nil {
		return nil, err
	}
	outDoc, err := raw(stored)
	if err != nil {
		return nil, err
	}
	for k, v := range wantDoc {
		before, had := baseDoc[k]
		if had && reflect.DeepEqual(before, v) {
			continue // untouched: the stored value stands
		}
		outDoc[k] = v
	}
	// Whatever the baseline had and this request cleared is removed, which is
	// what $unset does in the real write.
	for k := range baseDoc {
		if _, still := wantDoc[k]; !still {
			delete(outDoc, k)
		}
	}
	encoded, err := bson.Marshal(outDoc)
	if err != nil {
		return nil, err
	}
	var merged models.Project
	if err := bson.Unmarshal(encoded, &merged); err != nil {
		return nil, err
	}
	merged.ID = want.ID
	return &merged, nil
}

func (m *mockProjectRepo) Update(_ context.Context, id string, p *models.Project) error {
	if m.updateErr != nil {
		return m.updateErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.projects[id]; !ok {
		return fmt.Errorf("project not found: %s", id)
	}
	p.UpdatedAt = time.Now()
	stored := *p
	// The revision is RAISED, never set — the real repository applies it with
	// $max. Storing whatever it is handed would let a stale writer rewind it
	// here while production kept it monotonic, which is the opposite of what
	// a mock is for.
	if prev := m.projects[id]; prev != nil && prev.LLMConfigRevision > stored.LLMConfigRevision {
		stored.LLMConfigRevision = prev.LLMConfigRevision
	}
	m.projects[id] = &stored
	p.LLMConfigRevision = stored.LLMConfigRevision
	return nil
}

func (m *mockProjectRepo) Delete(_ context.Context, id string) error {
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.projects[id]; !ok {
		return fmt.Errorf("project not found: %s", id)
	}
	delete(m.projects, id)
	return nil
}

// DeleteCascade for the in-memory mock just records the call and
// drops the project — handler tests assert by inspecting cascadeCalls
// and the projects map. The real cascade across child collections is
// covered by the integration tests with a real Mongo TestContainer.
func (m *mockProjectRepo) DeleteCascade(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cascadeCalls = append(m.cascadeCalls, id)
	if m.deleteCascadeErr != nil {
		return m.deleteCascadeErr
	}
	delete(m.projects, id)
	return nil
}

func (m *mockProjectRepo) Count(_ context.Context) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.projects), nil
}

// SetSchemaIndexStatus mirrors database.ProjectRepository.SetSchemaIndexStatus —
// in-memory version for the handler unit tests. ready stamps UpdatedAt,
// failed carries error, other statuses clear error.
func (m *mockProjectRepo) SetSchemaIndexStatus(_ context.Context, id, status, errMsg string) error {
	if m.setStatusErr != nil {
		return m.setStatusErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok {
		return fmt.Errorf("project not found: %s", id)
	}
	p.SchemaIndexStatus = status
	if status == models.SchemaIndexStatusReady {
		now := time.Now()
		p.SchemaIndexUpdatedAt = &now
	}
	if status == models.SchemaIndexStatusFailed {
		p.SchemaIndexError = errMsg
	} else {
		p.SchemaIndexError = ""
	}
	// Mirrors the real repo: a forced-rebuild request is consumed by the run it
	// was made for, so it is cleared when that run SETTLES and not on the way
	// into one. pending_indexing and indexing are the two states it has to
	// survive — /reindex sets it and then moves to pending_indexing, and the
	// worker claims it into indexing before reading it.
	switch status {
	case models.SchemaIndexStatusReady,
		models.SchemaIndexStatusFailed,
		models.SchemaIndexStatusCancelled,
		models.SchemaIndexStatusNeedsReindex:
		p.SchemaIndexForce = false
	}
	return nil
}

// RequestForcedReindex mirrors the real repo: it marks the project, which is
// where the worker reads the request from and therefore where the tests assert
// it.
func (m *mockProjectRepo) RequestForcedReindex(_ context.Context, id string) error {
	if m.forceErr != nil {
		return m.forceErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok {
		return fmt.Errorf("project not found")
	}
	p.SchemaIndexForce = true
	return nil
}

func (m *mockProjectRepo) BeginReindex(_ context.Context, id string, staleIndexingBefore time.Time) (bool, error) {
	if m.beginReindexErr != nil {
		return false, m.beginReindexErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok {
		return false, nil
	}
	// Atomic conditional (mirrors the real repo): refuse a *fresh* indexing row
	// (another cleanup in progress), claim any non-indexing status or a *stale*
	// indexing row (updated_at before the cutoff → crashed run / abandoned lock).
	if p.SchemaIndexStatus == models.SchemaIndexStatusIndexing && !p.UpdatedAt.Before(staleIndexingBefore) {
		return false, nil
	}
	p.SchemaIndexStatus = models.SchemaIndexStatusIndexing
	p.SchemaIndexError = ""
	p.UpdatedAt = time.Now()
	return true, nil
}

func (m *mockProjectRepo) CountWithWarehouse(_ context.Context) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, p := range m.projects {
		// Each configured warehouse is one data source (mirrors the real repo's
		// aggregation over EffectiveWarehouses()).
		n += len(p.EffectiveWarehouses())
	}
	return n, nil
}

// mockDiscoveryRepo implements database.DiscoveryRepo using an in-memory slice.
type mockDiscoveryRepo struct {
	mu          sync.Mutex
	discoveries []*models.DiscoveryResult

	getErr       error
	getLatErr    error
	getDateErr   error
	listErr      error
	hasResultErr error
	// onHasResultForRun fires inside HasResultForRun — see there.
	onHasResultForRun func()
}

// HasResultForRun mirrors the real repo: it asks the stored discoveries, not
// the run's own pointer, because BeginResume clears that pointer.
func (m *mockDiscoveryRepo) HasResultForRun(_ context.Context, runID string) (bool, error) {
	// Fires where the real call sits: after the handler has read the run and
	// before it writes. The seam a test uses to move the run under a decision
	// that has already been made.
	if m.onHasResultForRun != nil {
		m.onHasResultForRun()
	}
	if m.hasResultErr != nil {
		return false, m.hasResultErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.discoveries {
		if d.RunID == runID {
			return true, nil
		}
	}
	return false, nil
}

func newMockDiscoveryRepo() *mockDiscoveryRepo {
	return &mockDiscoveryRepo{}
}

func (m *mockDiscoveryRepo) GetByID(_ context.Context, id string) (*models.DiscoveryResult, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, d := range m.discoveries {
		if d.ID == id {
			cp := *d
			return &cp, nil
		}
	}
	return nil, nil
}

func (m *mockDiscoveryRepo) GetLatest(_ context.Context, projectID string) (*models.DiscoveryResult, error) {
	if m.getLatErr != nil {
		return nil, m.getLatErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var latest *models.DiscoveryResult
	for _, d := range m.discoveries {
		if d.ProjectID == projectID {
			if latest == nil || d.DiscoveryDate.After(latest.DiscoveryDate) {
				latest = d
			}
		}
	}
	if latest == nil {
		return nil, nil
	}
	cp := *latest
	return &cp, nil
}

func (m *mockDiscoveryRepo) GetByDate(_ context.Context, projectID string, date time.Time) (*models.DiscoveryResult, error) {
	if m.getDateErr != nil {
		return nil, m.getDateErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	dateStr := date.Format("2006-01-02")
	for _, d := range m.discoveries {
		if d.ProjectID == projectID && d.DiscoveryDate.Format("2006-01-02") == dateStr {
			cp := *d
			return &cp, nil
		}
	}
	return nil, nil
}

func (m *mockDiscoveryRepo) List(_ context.Context, projectID string, limit int) ([]*models.DiscoveryResult, error) {
	if m.listErr != nil {
		return nil, m.listErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var result []*models.DiscoveryResult
	for _, d := range m.discoveries {
		if d.ProjectID == projectID {
			cp := *d
			result = append(result, &cp)
		}
	}
	if limit > 0 && limit < len(result) {
		result = result[:limit]
	}
	return result, nil
}

func (m *mockDiscoveryRepo) add(d *models.DiscoveryResult) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.discoveries = append(m.discoveries, d)
}

// mockRunRepo implements database.RunRepo using an in-memory map.
type mockRunRepo struct {
	mu     sync.Mutex
	runs   map[string]*models.DiscoveryRun
	nextID int

	createErr     error
	getErr        error
	getLatestErr  error
	getRunningErr error
	// getRunningErrAfter, when > 0, makes GetOtherRunningByProject succeed
	// for that many calls and then fail with getRunningErr. The resume path
	// asks twice — once before its atomic flip and once after — and the two
	// have to be told apart, because only the second has a half-started
	// attempt to stand down.
	getRunningErrAfter int
	getRunningCalls    int
	failErr            error
	cancelErr          error
	discardErr         error

	// Resume-path state. createdParams records what Create was handed, so a
	// test can assert the run's own parameters were persisted; beginResume*
	// control the atomic flip the resume handler depends on.
	createdParams   []models.RunParams
	beginResumeErr  error
	beginResumeRuns []string
	// requestPauseErr forces RequestPause to fail, so the handler's 500 path
	// can be exercised separately from its ErrNoPausableRun 409.
	requestPauseErr error
	// requestPauseCalls records (runID, attempt, deadline) per call, so a test
	// can assert the attempt the handler fenced on and whether a deadline was
	// stamped at all.
	requestPauseCalls []pauseCall
	// onBeginResume fires inside BeginResume, after the flip — the hook a
	// test uses to make a competing run appear in the window the pre-check
	// cannot see.
	onBeginResume func()

	// defaultRun, when set, is what GetByID answers for a run ID that was
	// never seeded. Nil keeps the strict behaviour every 404 test wants —
	// an unknown run is nil, nil. The live-feed tests set it because every
	// one of them invents its own run ID and only cares about the attempt
	// the handler reads off the run.
	defaultRun *models.DiscoveryRun
}

func newMockRunRepo() *mockRunRepo {
	return &mockRunRepo{
		runs: make(map[string]*models.DiscoveryRun),
	}
}

func (m *mockRunRepo) Create(_ context.Context, projectID string, params models.RunParams) (string, error) {
	if m.createErr != nil {
		return "", m.createErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.createdParams = append(m.createdParams, params)
	m.nextID++
	id := fmt.Sprintf("run-%d", m.nextID)
	m.runs[id] = &models.DiscoveryRun{
		ID:        id,
		ProjectID: projectID,
		Status:    "running",
		Phase:     "starting",
		StartedAt: time.Now(),
		UpdatedAt: time.Now(),
		Attempt:   1,
		MaxSteps:  params.MaxSteps,
		MinSteps:  params.MinSteps,
		Areas:     params.Areas,
		Effort:    params.Effort,
	}
	return id, nil
}

// BeginResume mirrors the repository's atomic semantics: only a `failed` or
// `paused` run flips, so a second concurrent call sees a running run and is
// refused — which is the behaviour the double-click test exercises.
func (m *mockRunRepo) BeginResume(_ context.Context, runID string) (*models.DiscoveryRun, error) {
	if m.beginResumeErr != nil {
		return nil, m.beginResumeErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	run, ok := m.runs[runID]
	if !ok || (run.Status != "failed" && run.Status != models.RunStatusPaused) {
		return nil, database.ErrNoResumableRun
	}
	m.beginResumeRuns = append(m.beginResumeRuns, runID)
	run.Status = "running"
	run.Attempt++
	if run.Attempt < 2 {
		run.Attempt = 2
	}
	now := time.Now()
	run.LastResumedAt = &now
	run.Error = ""
	// Cleared like the repository does: a request stamped against the previous
	// attempt must not stop the one this flip starts.
	run.PauseRequestedAt = nil
	run.PauseRequestedAttempt = 0
	run.PauseDeadlineAt = nil
	run.UpdatedAt = now
	copied := *run
	if m.onBeginResume != nil {
		m.onBeginResume()
	}
	return &copied, nil
}

// requestPauseCallsSafe reads the recorded RequestPause calls under the lock,
// so a test cannot race the handler's own goroutines. On the fixture rather
// than the repo because every pause test reaches it through the fixture.
func (f *resumeFixture) requestPauseCallsSafe() []pauseCall {
	f.runs.mu.Lock()
	defer f.runs.mu.Unlock()
	out := make([]pauseCall, len(f.runs.requestPauseCalls))
	copy(out, f.runs.requestPauseCalls)
	return out
}

// pauseCall is one recorded RequestPause invocation.
type pauseCall struct {
	RunID    string
	Attempt  int
	Deadline time.Time
}

// RequestPause mirrors the repository's filter: only an active, non-discarded
// run on the caller's attempt accepts a request, and only when none is already
// pending that has not lapsed. A test that wants the duplicate-request 409
// simply calls twice.
func (m *mockRunRepo) RequestPause(_ context.Context, runID string, attempt int, deadline time.Time) (*models.DiscoveryRun, error) {
	if m.requestPauseErr != nil {
		return nil, m.requestPauseErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	run, ok := m.runs[runID]
	if !ok || run.DiscardedAt != nil {
		return nil, database.ErrNoPausableRun
	}
	if run.Status != "running" && run.Status != "pending" {
		return nil, database.ErrNoPausableRun
	}
	// The attempt fence, with the same legacy equivalence attemptFence
	// encodes: 0, 1 and "absent" are all the run nobody has resumed.
	current := run.Attempt
	if current == 0 {
		current = 1
	}
	asked := attempt
	if asked == 0 {
		asked = 1
	}
	if current != asked {
		return nil, database.ErrNoPausableRun
	}
	// A pending request that has not lapsed refuses a second one.
	if run.PauseRequestedAt != nil {
		lapsed := run.PauseDeadlineAt != nil && !time.Now().Before(*run.PauseDeadlineAt)
		if !lapsed {
			return nil, database.ErrNoPausableRun
		}
	}
	m.requestPauseCalls = append(m.requestPauseCalls, pauseCall{RunID: runID, Attempt: attempt, Deadline: deadline})
	now := time.Now()
	run.PauseRequestedAt = &now
	run.PauseRequestedAttempt = attempt
	if deadline.IsZero() {
		run.PauseDeadlineAt = nil
	} else {
		d := deadline
		run.PauseDeadlineAt = &d
	}
	run.UpdatedAt = now
	copied := *run
	return &copied, nil
}

func (m *mockRunRepo) GetByID(_ context.Context, runID string) (*models.DiscoveryRun, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		if m.defaultRun == nil {
			return nil, nil
		}
		cp := *m.defaultRun
		return &cp, nil
	}
	cp := *r
	return &cp, nil
}

func (m *mockRunRepo) GetLatestByProject(_ context.Context, projectID string) (*models.DiscoveryRun, error) {
	if m.getLatestErr != nil {
		return nil, m.getLatestErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var latest *models.DiscoveryRun
	for _, r := range m.runs {
		if r.ProjectID == projectID {
			if latest == nil || r.StartedAt.After(latest.StartedAt) {
				latest = r
			}
		}
	}
	if latest == nil {
		return nil, nil
	}
	cp := *latest
	return &cp, nil
}

func (m *mockRunRepo) GetOtherRunningByProject(ctx context.Context, projectID, excludeRunID string) (*models.DiscoveryRun, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	m.mu.Lock()
	m.getRunningCalls++
	failNow := m.getRunningErr != nil && m.getRunningCalls > m.getRunningErrAfter
	m.mu.Unlock()
	if failNow {
		return nil, m.getRunningErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, r := range m.runs {
		if r.ID == excludeRunID || r.ProjectID != projectID {
			continue
		}
		if r.Status == "pending" || r.Status == "running" {
			copied := *r
			return &copied, nil
		}
	}
	return nil, nil
}

func (m *mockRunRepo) GetRunningByProject(_ context.Context, projectID string) (*models.DiscoveryRun, error) {
	if m.getRunningErr != nil {
		return nil, m.getRunningErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// Collect all running/pending candidates and return the oldest one.
	// Without explicit ordering Go map iteration is randomized, and the
	// TriggerDiscovery handler's "already running" check assumes the
	// returned run is a stable, oldest-wins choice (it specifically
	// ignores the just-reserved run via `running.ID != runID`). A
	// random return could pick the just-reserved pending run and make
	// the handler skip the 409 branch — causing intermittent test
	// failures under map-order randomization.
	var candidates []*models.DiscoveryRun
	for _, r := range m.runs {
		if r.ProjectID == projectID && (r.Status == "running" || r.Status == "pending") {
			candidates = append(candidates, r)
		}
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].StartedAt.Before(candidates[j].StartedAt)
	})
	cp := *candidates[0]
	return &cp, nil
}

// FailAttempt mirrors the repository's semantics: it applies only while the
// run is non-terminal AND still on the attempt the caller names, so a stale
// callback from a superseded attempt is a no-op.
func (m *mockRunRepo) FailAttempt(ctx context.Context, runID string, attempt int, errMsg string) (bool, error) {
	// A real driver refuses a write on a dead context; the handler's
	// post-flip cleanup depends on not being handed one.
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if m.failErr != nil {
		return false, m.failErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return false, fmt.Errorf("run not found: %s", runID)
	}
	if r.Status != "pending" && r.Status != "running" {
		return false, nil
	}
	// attempt <= 0 means "unknown, match anything".
	if attempt > 0 {
		recorded := r.Attempt
		if recorded == 0 {
			// A run with no attempt recorded predates the counter, so it
			// can only ever be on its first.
			recorded = 1
		}
		if recorded != attempt {
			return false, nil
		}
	}
	r.Status = "failed"
	r.Error = errMsg
	now := time.Now()
	r.CompletedAt = &now
	return true, nil
}

func (m *mockRunRepo) Fail(ctx context.Context, runID string, errMsg string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if m.failErr != nil {
		return m.failErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	r.Status = "failed"
	r.Error = errMsg
	now := time.Now()
	r.CompletedAt = &now
	return nil
}

func (m *mockRunRepo) Cancel(_ context.Context, runID string) error {
	if m.cancelErr != nil {
		return m.cancelErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	r.Status = "cancelled"
	now := time.Now()
	r.CompletedAt = &now
	return nil
}

func (m *mockRunRepo) Discard(_ context.Context, runID string, attempt int) error {
	if m.discardErr != nil {
		return m.discardErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	// Mirror the repo's filter: terminal, resultless, not already discarded,
	// and still on the attempt the caller read. attemptFence treats 0, 1 and
	// an absent field as the same unresumed run, so this does too.
	sameAttempt := r.Attempt == attempt || (attempt <= 1 && r.Attempt <= 1)
	if (r.Status != "failed" && r.Status != "cancelled") || r.DiscardedAt != nil || !sameAttempt {
		return database.ErrNotDiscardable
	}
	now := time.Now()
	r.DiscardedAt = &now
	r.LastCheckpointStep = 0
	return nil
}

func (m *mockRunRepo) SetPolicyReservationID(_ context.Context, runID, reservationID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	r.PolicyReservationID = reservationID
	return nil
}

func (m *mockRunRepo) ListTerminalWithReservation(_ context.Context, limit int) ([]*models.DiscoveryRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*models.DiscoveryRun, 0, len(m.runs))
	for _, r := range m.runs {
		terminal := r.Status == "completed" || r.Status == "failed" || r.Status == "cancelled"
		if terminal && r.PolicyReservationID != "" {
			cp := *r
			out = append(out, &cp)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (m *mockRunRepo) ClearPolicyReservationID(ctx context.Context, runID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	r.PolicyReservationID = ""
	r.PolicyReservationOwnerEndedAt = nil
	return nil
}

// ClearExplorationCheckpointMarker mirrors the repository's `failed`-only
// filter, because the handler tests care that a run which has since been
// resumed keeps its marker.
func (m *mockRunRepo) ClearExplorationCheckpointMarker(ctx context.Context, runID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	if r.Status != "failed" {
		return nil
	}
	r.LastCheckpointStep = 0
	return nil
}

// StampReservationOwnerEndedAt mirrors the repository's write-once semantics,
// because that is the behaviour the resume path depends on: the FIRST resume
// to find a lingering reservation records the answer and a later one must not
// overwrite it.
func (m *mockRunRepo) StampReservationOwnerEndedAt(ctx context.Context, runID string, endedAt time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if endedAt.IsZero() {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	if r.PolicyReservationOwnerEndedAt != nil {
		return nil
	}
	at := endedAt
	r.PolicyReservationOwnerEndedAt = &at
	return nil
}

func (m *mockRunRepo) ListTerminalWithoutCompletionHook(_ context.Context, limit int) ([]*models.DiscoveryRun, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*models.DiscoveryRun, 0, len(m.runs))
	for _, r := range m.runs {
		terminal := r.Status == "completed" || r.Status == "failed" || r.Status == "cancelled"
		if terminal && r.CompletionHooksFiredAt == nil {
			cp := *r
			out = append(out, &cp)
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (m *mockRunRepo) MarkCompletionHooksFired(_ context.Context, runID string, _ int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.runs[runID]
	if !ok {
		return fmt.Errorf("run not found: %s", runID)
	}
	now := time.Now()
	r.CompletionHooksFiredAt = &now
	return nil
}

// addRun inserts a run directly for testing.
func (m *mockRunRepo) addRun(run *models.DiscoveryRun) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runs[run.ID] = run
}

// mockFeedbackRepo implements database.FeedbackRepo using an in-memory slice.
//
// It applies the same (discovery, target, AUTHOR) key the real repository
// does, and computes the same aggregates, so a handler test that passes here
// would pass against Mongo. A mock that kept the old author-less key would
// make the handler tests agree with the bug.
type mockFeedbackRepo struct {
	mu     sync.Mutex
	items  []*models.Feedback
	nextID int

	upsertErr error
	listErr   error
	deleteErr error
}

func newMockFeedbackRepo() *mockFeedbackRepo {
	return &mockFeedbackRepo{}
}

func (m *mockFeedbackRepo) Upsert(_ context.Context, fb *models.Feedback) (*models.TargetFeedback, error) {
	if m.upsertErr != nil {
		return nil, m.upsertErr
	}
	m.mu.Lock()
	// Replace this reader's own earlier rating of this target, if any —
	// another reader's rating of the same target is a different row.
	replaced := false
	for i, existing := range m.items {
		if existing.DiscoveryID == fb.DiscoveryID &&
			existing.TargetType == fb.TargetType &&
			existing.TargetID == fb.TargetID &&
			existing.UserID == fb.UserID {
			fb.ID = existing.ID
			stored := *fb
			m.items[i] = &stored
			replaced = true
			break
		}
	}
	if !replaced {
		m.nextID++
		fb.ID = fmt.Sprintf("fb-%d", m.nextID)
		stored := *fb
		m.items = append(m.items, &stored)
	}
	m.mu.Unlock()

	return m.target(fb.DiscoveryID, fb.UserID, fb.TargetType, fb.TargetID), nil
}

func (m *mockFeedbackRepo) ListByDiscovery(_ context.Context, discoveryID, userID string) ([]*models.TargetFeedback, error) {
	if m.listErr != nil {
		return nil, m.listErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	// One entry per rated target, in a stable order, like the pipeline's $sort.
	seen := map[string]bool{}
	keys := make([][2]string, 0)
	for _, fb := range m.items {
		if fb.DiscoveryID != discoveryID {
			continue
		}
		k := fb.TargetType + "\x00" + fb.TargetID
		if !seen[k] {
			seen[k] = true
			keys = append(keys, [2]string{fb.TargetType, fb.TargetID})
		}
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i][0] != keys[j][0] {
			return keys[i][0] < keys[j][0]
		}
		return keys[i][1] < keys[j][1]
	})

	out := make([]*models.TargetFeedback, 0, len(keys))
	for _, k := range keys {
		out = append(out, m.aggregateLocked(discoveryID, userID, k[0], k[1]))
	}
	return out, nil
}

func (m *mockFeedbackRepo) ListRowsByDiscovery(_ context.Context, discoveryID string) ([]*models.Feedback, error) {
	if m.listErr != nil {
		return nil, m.listErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*models.Feedback, 0)
	for _, fb := range m.items {
		if fb.DiscoveryID == discoveryID {
			cp := *fb
			out = append(out, &cp)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TargetType != out[j].TargetType {
			return out[i].TargetType < out[j].TargetType
		}
		if out[i].TargetID != out[j].TargetID {
			return out[i].TargetID < out[j].TargetID
		}
		return out[i].UserID < out[j].UserID
	})
	return out, nil
}

func (m *mockFeedbackRepo) DeleteMine(_ context.Context, discoveryID, userID, targetType, targetID string) (*models.TargetFeedback, error) {
	if m.deleteErr != nil {
		return nil, m.deleteErr
	}
	m.mu.Lock()
	for i, fb := range m.items {
		if fb.DiscoveryID == discoveryID && fb.UserID == userID &&
			fb.TargetType == targetType && fb.TargetID == targetID {
			m.items = append(m.items[:i], m.items[i+1:]...)
			break
		}
	}
	m.mu.Unlock()

	// Idempotent: no row to remove is the state the caller asked for.
	return m.target(discoveryID, userID, targetType, targetID), nil
}

func (m *mockFeedbackRepo) Delete(_ context.Context, id string) error {
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, fb := range m.items {
		if fb.ID == id {
			m.items = append(m.items[:i], m.items[i+1:]...)
			return nil
		}
	}
	return fmt.Errorf("feedback not found: %s", id)
}

func (m *mockFeedbackRepo) target(discoveryID, userID, targetType, targetID string) *models.TargetFeedback {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.aggregateLocked(discoveryID, userID, targetType, targetID)
}

func (m *mockFeedbackRepo) aggregateLocked(discoveryID, userID, targetType, targetID string) *models.TargetFeedback {
	out := &models.TargetFeedback{
		DiscoveryID: discoveryID,
		TargetType:  targetType,
		TargetID:    targetID,
	}
	for _, fb := range m.items {
		if fb.DiscoveryID != discoveryID || fb.TargetType != targetType || fb.TargetID != targetID {
			continue
		}
		switch fb.Rating {
		case models.RatingLike:
			out.Likes++
		case models.RatingDislike:
			out.Dislikes++
		}
		if fb.UserID == userID {
			cp := *fb
			out.Mine = &cp
		}
	}
	return out
}

// mockDomainPackRepo implements database.DomainPackRepo using an in-memory map.
type mockDomainPackRepo struct {
	mu     sync.Mutex
	packs  map[string]*models.DomainPack
	nextID int

	createErr error
	getErr    error
	listErr   error
	updateErr error
	deleteErr error
}

func newMockDomainPackRepo() *mockDomainPackRepo {
	return &mockDomainPackRepo{packs: make(map[string]*models.DomainPack)}
}

func (m *mockDomainPackRepo) Create(_ context.Context, pack *models.DomainPack) error {
	if m.createErr != nil {
		return m.createErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, exists := m.packs[pack.Slug]; exists {
		return fmt.Errorf("domain pack with slug %q already exists", pack.Slug)
	}
	m.nextID++
	pack.ID = fmt.Sprintf("dp-%d", m.nextID)
	pack.CreatedAt = time.Now()
	pack.UpdatedAt = time.Now()
	// Mirrors the repository: a new pack is revision 1 with no log, and
	// whatever history the caller carried in belongs to another pack.
	pack.Revision = 1
	pack.Revisions = nil
	stored := *pack
	m.packs[pack.Slug] = &stored
	return nil
}

func (m *mockDomainPackRepo) GetBySlug(_ context.Context, slug string) (*models.DomainPack, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.packs[slug]
	if !ok {
		return nil, nil
	}
	cp := *p
	return &cp, nil
}

func (m *mockDomainPackRepo) GetByID(_ context.Context, id string) (*models.DomainPack, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.packs {
		if p.ID == id {
			cp := *p
			return &cp, nil
		}
	}
	return nil, nil
}

func (m *mockDomainPackRepo) List(_ context.Context, publishedOnly bool) ([]*models.DomainPack, error) {
	if m.listErr != nil {
		return nil, m.listErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	result := make([]*models.DomainPack, 0)
	for _, p := range m.packs {
		if publishedOnly && !p.IsPublished {
			continue
		}
		cp := *p
		result = append(result, &cp)
	}
	return result, nil
}

// Update mirrors DomainPackRepository.Update, including the parts the handler
// depends on being true: the body's revision fields are ignored, the write is
// pinned on the revision the caller read, and the bump and the log append
// happen together.
func (m *mockDomainPackRepo) Update(_ context.Context, slug string, pack *models.DomainPack, atRevision int, rev *models.PackRevision) error {
	if m.updateErr != nil {
		return m.updateErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	current, ok := m.packs[slug]
	if !ok {
		return fmt.Errorf("domain pack not found: %s", slug)
	}
	pack.UpdatedAt = time.Now()
	stored := *pack
	stored.Revision = current.Revision
	stored.Revisions = current.Revisions
	if rev != nil {
		if rev.Origin == "" {
			return fmt.Errorf("update domain pack %s: a revision must say where it came from", slug)
		}
		if current.Revision != atRevision {
			return database.ErrPackRevisionConflict
		}
		entry := *rev
		entry.Revision = atRevision + 1
		if entry.CreatedAt.IsZero() {
			entry.CreatedAt = time.Now()
		}
		stored.Revision = atRevision + 1
		stored.Revisions = append(append([]models.PackRevision{}, current.Revisions...), entry)
		if max := database.PackRevisionHistoryMax(); len(stored.Revisions) > max {
			stored.Revisions = stored.Revisions[len(stored.Revisions)-max:]
		}
	}
	m.packs[slug] = &stored
	return nil
}

func (m *mockDomainPackRepo) Delete(_ context.Context, slug string) error {
	if m.deleteErr != nil {
		return m.deleteErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.packs[slug]; !ok {
		return fmt.Errorf("domain pack not found: %s", slug)
	}
	delete(m.packs, slug)
	return nil
}

func (m *mockDomainPackRepo) add(pack *models.DomainPack) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if pack.ID == "" {
		m.nextID++
		pack.ID = fmt.Sprintf("dp-%d", m.nextID)
	}
	m.packs[pack.Slug] = pack
}

// testDomainPack returns a minimal domain pack for testing.
func testDomainPack(slug, category string) *models.DomainPack {
	return &models.DomainPack{
		Slug:        slug,
		Name:        slug,
		IsPublished: true,
		Categories: []models.PackCategory{
			{ID: category, Name: category, Description: "test category"},
		},
		Prompts: models.PackPrompts{
			Base: models.BasePrompts{
				BaseContext:     "Context: {{PROFILE}}\n{{PREVIOUS_CONTEXT}}",
				Exploration:     "Explore {{DATASET}} using {{SCHEMA_INFO}} with {{FILTER}} {{FILTER_CONTEXT}} {{FILTER_RULE}} areas: {{ANALYSIS_AREAS}}",
				Recommendations: "Recommend based on {{INSIGHTS_DATA}} summary: {{INSIGHTS_SUMMARY}} date: {{DISCOVERY_DATE}}",
			},
			Categories: map[string]models.CategoryPrompts{
				category: {ExplorationContext: "Category-specific context for " + category},
			},
		},
		AnalysisAreas: models.PackAnalysisAreas{
			Base: []models.PackAnalysisArea{
				{
					ID: "test_area", Name: "Test Area", Description: "Test analysis area",
					Keywords: []string{"test"}, Priority: 1,
					Prompt: "Analyze {{DATASET}} with {{TOTAL_QUERIES}} queries: {{QUERY_RESULTS}}",
				},
			},
			Categories: map[string][]models.PackAnalysisArea{},
		},
		ProfileSchema: models.PackProfileSchema{
			Base:       map[string]interface{}{"type": "object", "properties": map[string]interface{}{}},
			Categories: map[string]map[string]interface{}{},
		},
	}
}

// mockPricingRepo implements database.PricingRepo using a single in-memory value.
type mockPricingRepo struct {
	mu      sync.Mutex
	pricing *models.Pricing

	getErr  error
	saveErr error
}

func newMockPricingRepo() *mockPricingRepo {
	return &mockPricingRepo{}
}

func (m *mockPricingRepo) Get(_ context.Context) (*models.Pricing, error) {
	if m.getErr != nil {
		return nil, m.getErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.pricing == nil {
		return nil, nil
	}
	cp := *m.pricing
	return &cp, nil
}

func (m *mockPricingRepo) Save(_ context.Context, pricing *models.Pricing) error {
	if m.saveErr != nil {
		return m.saveErr
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	pricing.UpdatedAt = time.Now()
	stored := *pricing
	m.pricing = &stored
	return nil
}

// mockRunner implements runner.Runner for testing discovery trigger/cancel.
type mockRunner struct {
	mu       sync.Mutex
	runCalls []runner.RunOptions
	canceled []string

	runErr    error
	cancelErr error
}

func newMockRunner() *mockRunner {
	return &mockRunner{}
}

func (m *mockRunner) Run(_ context.Context, opts runner.RunOptions) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.runCalls = append(m.runCalls, opts)
	if m.runErr != nil {
		return m.runErr
	}
	return nil
}

func (m *mockRunner) RunSync(_ context.Context, _ runner.RunSyncOptions) (*runner.RunSyncResult, error) {
	return &runner.RunSyncResult{Output: []byte("{}")}, nil
}

func (m *mockRunner) Cancel(_ context.Context, runID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.canceled = append(m.canceled, runID)
	if m.cancelErr != nil {
		return m.cancelErr
	}
	return nil
}

func (m *mockRunner) RunIndexSchema(_ context.Context, _ runner.IndexSchemaOptions) error {
	return nil // discovery-trigger tests don't exercise indexing
}

func (m *mockRunner) RunValidateDoc(_ context.Context, _ runner.ValidateDocOptions) error {
	return nil // discovery-trigger tests don't exercise validate-doc
}
