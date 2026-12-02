package discovery

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

func feedbackTestDiscoveries() []*models.DiscoveryResult {
	return []*models.DiscoveryResult{{
		ID: "disc-1",
		Insights: []models.Insight{
			{ID: "ins-a", Name: "Insight A"},
		},
		// Stored order. The dashboard sorts by priority, so the card shown
		// first is "Fix delivery delays" even though it is stored second.
		Recommendations: []models.Recommendation{
			{ID: "rec-low", Title: "Tweak banner copy", Priority: 3},
			{ID: "rec-high", Title: "Fix delivery delays", Priority: 1},
		},
	}}
}

func TestBuildFeedbackSummaries_RecommendationByID(t *testing.T) {
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-high", Rating: "like", Comment: "yes"},
	}

	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	if len(got) != 1 {
		t.Fatalf("got %d summaries, want 1", len(got))
	}
	if got[0].InsightName != "Fix delivery delays" {
		t.Errorf("InsightName = %q, want %q", got[0].InsightName, "Fix delivery delays")
	}
	if got[0].Rating != "like" || got[0].Comment != "yes" {
		t.Errorf("rating/comment not carried over: %+v", got[0])
	}
}

func TestBuildFeedbackSummaries_LegacyKeys(t *testing.T) {
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "0", Rating: "dislike"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "0", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
	}

	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	want := []string{"Tweak banner copy", "Insight A", "Insight A"}
	if len(got) != len(want) {
		t.Fatalf("got %d summaries, want %d", len(got), len(want))
	}
	for i, w := range want {
		if got[i].InsightName != w {
			t.Errorf("summary %d: InsightName = %q, want %q", i, got[i].InsightName, w)
		}
	}
}

func TestBuildFeedbackSummaries_UnknownTarget(t *testing.T) {
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "missing", Rating: "like"},
	}

	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	if len(got) != 1 || got[0].InsightName != "recommendation #missing" {
		t.Errorf("got %+v, want fallback name %q", got, "recommendation #missing")
	}
}

// --- per-reader feedback: several rows per finding fold into one summary ---

// fiveReaders rates one insight five ways.
func fiveReaders() []database.FeedbackEntry {
	return []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "sample too small"},
	}
}

func TestBuildFeedbackSummaries_OneEntryPerFindingNotPerReader(t *testing.T) {
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), fiveReaders())

	if len(got) != 1 {
		t.Fatalf("summaries = %d, want 1 — five readers rated ONE finding: %+v", len(got), got)
	}
	if got[0].InsightName != "Insight A" {
		t.Errorf("name = %q, want \"Insight A\"", got[0].InsightName)
	}
	if got[0].Likes != 4 || got[0].Dislikes != 1 {
		t.Errorf("split = %d like / %d dislike, want 4/1", got[0].Likes, got[0].Dislikes)
	}
	if got[0].Rating != "like" {
		t.Errorf("rating = %q, want like — 4 of 5 found it useful", got[0].Rating)
	}
	if got[0].Comment != "sample too small" {
		t.Errorf("comment = %q, want the dissenting reader's reason", got[0].Comment)
	}
}

func TestBuildFeedbackSummaries_AggregateVerdict(t *testing.T) {
	entry := func(rating string) database.FeedbackEntry {
		return database.FeedbackEntry{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: rating}
	}
	cases := []struct {
		name            string
		likes, dislikes int
		want            string
	}{
		// Dislike only when it actually outnumbers like. A tie stays MONITOR:
		// AVOID suppresses a line of enquiry, which is the lossy direction.
		{"unanimous dislike", 0, 3, "dislike"},
		{"mostly dislike", 1, 3, "dislike"},
		{"even split", 1, 1, "like"},
		{"even split, larger", 4, 4, "like"},
		{"mostly like", 8, 1, "like"},
		{"single dislike", 0, 1, "dislike"},
		{"single like", 1, 0, "like"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			entries := make([]database.FeedbackEntry, 0, tc.likes+tc.dislikes)
			for i := 0; i < tc.likes; i++ {
				entries = append(entries, entry("like"))
			}
			for i := 0; i < tc.dislikes; i++ {
				entries = append(entries, entry("dislike"))
			}
			got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
			if len(got) != 1 {
				t.Fatalf("summaries = %d, want 1", len(got))
			}
			if got[0].Rating != tc.want {
				t.Errorf("rating = %q, want %q (%d like / %d dislike)", got[0].Rating, tc.want, tc.likes, tc.dislikes)
			}
			if got[0].Likes != tc.likes || got[0].Dislikes != tc.dislikes {
				t.Errorf("split = %d/%d, want %d/%d", got[0].Likes, got[0].Dislikes, tc.likes, tc.dislikes)
			}
		})
	}
}

func TestBuildFeedbackSummaries_DeduplicatesIdenticalReasons(t *testing.T) {
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "wrong metric"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "wrong metric"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "not our segment"},
	}
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	if len(got) != 1 {
		t.Fatalf("summaries = %d, want 1", len(got))
	}
	if got[0].Comment != "wrong metric; not our segment" {
		t.Errorf("comment = %q, want each distinct reason once", got[0].Comment)
	}
	if got[0].Dislikes != 3 {
		t.Errorf("dislikes = %d, want 3 — deduping reasons must not dedupe READERS", got[0].Dislikes)
	}
}

func TestBuildFeedbackSummaries_DistinctFindingsStaySeparate(t *testing.T) {
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-high", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-high", Rating: "dislike"},
	}
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	if len(got) != 2 {
		t.Fatalf("summaries = %d, want 2 (one insight, one recommendation): %+v", len(got), got)
	}
	// First-seen order, so the prompt is stable run to run.
	if got[0].InsightName != "Insight A" || got[1].InsightName != "Fix delivery delays" {
		t.Errorf("order = %q, %q — want first-seen order", got[0].InsightName, got[1].InsightName)
	}
}

// --- the rendered prompt ---

// renderFeedbackFor renders the previous-context block for the given feedback
// so the two prompt sections can be asserted on as the next run would read
// them.
func renderFeedbackFor(t *testing.T, feedback []models.FeedbackSummary) string {
	t.Helper()
	o := &Orchestrator{}
	pctx := models.NewProjectContext("test")
	pctx.TotalDiscoveries = 5
	return o.buildPreviousContext(pctx, nil, nil, feedback, nil, nil)
}

func TestRenderPreviousContext_DisagreedFindingAppearsInExactlyOneSection(t *testing.T) {
	// One finding, readers split 1–1. It must not be told to the next run as
	// both "AVOID" and "MONITOR" at once.
	out := renderFeedbackFor(t, buildFeedbackSummaries(feedbackTestDiscoveries(), []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "not our segment"},
	}))

	if strings.Count(out, "Insight A") != 1 {
		t.Errorf("finding named %d times, want exactly 1:\n%s", strings.Count(out, "Insight A"), out)
	}
	if strings.Contains(out, "Disliked Insights (AVOID)") {
		t.Errorf("an even split was rendered as AVOID:\n%s", out)
	}
	if !strings.Contains(out, "Liked Insights (MONITOR)") {
		t.Errorf("an even split should render as MONITOR:\n%s", out)
	}
}

func TestRenderPreviousContext_CarriesTheSplit(t *testing.T) {
	out := renderFeedbackFor(t, buildFeedbackSummaries(feedbackTestDiscoveries(), fiveReaders()))

	if !strings.Contains(out, "marked useful by 4 of 5 readers") {
		t.Errorf("the prompt does not say how strong the signal is:\n%s", out)
	}
	if !strings.Contains(out, "sample too small") {
		t.Errorf("the dissenting reason was dropped:\n%s", out)
	}
}

func TestRenderPreviousContext_SingleReaderReadsPlainly(t *testing.T) {
	// One reader is the ordinary case on a small team; "1 of 1 readers" would
	// be noise.
	out := renderFeedbackFor(t, buildFeedbackSummaries(feedbackTestDiscoveries(), []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "wrong metric"},
	}))

	if !strings.Contains(out, "marked not useful") {
		t.Errorf("missing the plain verdict:\n%s", out)
	}
	if strings.Contains(out, "of 1 readers") {
		t.Errorf("a lone rating should not be rendered as a tally:\n%s", out)
	}
}

func TestRenderPreviousContext_MajorityDislikeIsAvoid(t *testing.T) {
	out := renderFeedbackFor(t, buildFeedbackSummaries(feedbackTestDiscoveries(), []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "wrong metric"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike"},
	}))

	if !strings.Contains(out, "Disliked Insights (AVOID)") {
		t.Errorf("3-of-4 dislike should render as AVOID:\n%s", out)
	}
	if !strings.Contains(out, "marked not useful by 3 of 4 readers") {
		t.Errorf("missing the tally:\n%s", out)
	}
	if strings.Contains(out, "Liked Insights (MONITOR)") {
		t.Errorf("the finding was rendered in both sections:\n%s", out)
	}
}

func TestBuildFeedbackSummaries_BoundsOneFindingsReasons(t *testing.T) {
	// A finding has one comment per reader, and the API lets each be long.
	// This text is FIXED context in the previous-context frame — the budget's
	// refit drops prior findings, not this — so a well-read project would
	// otherwise push the prompt over on feedback alone.
	entries := make([]database.FeedbackEntry, 0, 20)
	for i := 0; i < 20; i++ {
		entries = append(entries, database.FeedbackEntry{
			DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a",
			Rating:  "dislike",
			Comment: fmt.Sprintf("reader %02d: %s", i, strings.Repeat("x", 300)),
		})
	}

	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	if len(got) != 1 {
		t.Fatalf("summaries = %d, want 1", len(got))
	}
	if n := utf8.RuneCountInString(got[0].Comment); n > maxFeedbackCommentChars+400 {
		t.Errorf("one finding carried %d characters of reasons; the budget is %d per finding",
			n, maxFeedbackCommentChars)
	}
	if got[0].Comment == "" {
		t.Error("the budget dropped every reason; at least the first should survive")
	}
	// The votes are the signal and are never dropped.
	if got[0].Dislikes != 20 {
		t.Errorf("dislikes = %d, want 20 — bounding the text must not bound the count", got[0].Dislikes)
	}
	if got[0].Rating != "dislike" {
		t.Errorf("rating = %q, want dislike", got[0].Rating)
	}
}

func TestBuildFeedbackSummaries_ShortReasonsAllSurvive(t *testing.T) {
	// The common case is a handful of brief reasons; none should be lost.
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "wrong metric"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "dislike", Comment: "not our segment"},
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like", Comment: "useful anyway"},
	}
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), entries)
	for _, want := range []string{"wrong metric", "not our segment", "useful anyway"} {
		if !strings.Contains(got[0].Comment, want) {
			t.Errorf("reason %q was dropped from %q", want, got[0].Comment)
		}
	}
}

func TestBuildFeedbackSummaries_TruncatesOneHugeHistoricalComment(t *testing.T) {
	// Feedback written before the API bounded comments has no length limit at
	// all, so a budget that only checks the total BEFORE appending lets the
	// first comment through whole. This text is fixed prompt context.
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), []database.FeedbackEntry{
		{
			DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a",
			Rating: "dislike", Comment: strings.Repeat("x", 600_000),
		},
	})
	if len(got) != 1 {
		t.Fatalf("summaries = %d, want 1", len(got))
	}
	if n := utf8.RuneCountInString(got[0].Comment); n > maxFeedbackCommentChars {
		t.Errorf("one historical comment contributed %d characters; the budget is %d", n, maxFeedbackCommentChars)
	}
	if got[0].Comment == "" {
		t.Error("the whole reason was dropped; it should be truncated, not lost")
	}
	if got[0].Dislikes != 1 {
		t.Errorf("dislikes = %d, want 1", got[0].Dislikes)
	}
}

func TestAppendBoundedReason_NeverExceedsTheBudget(t *testing.T) {
	// Separators count too, so appending always has to be measured against
	// the joined result rather than the sum of the parts.
	var reasons []string
	used := 0
	for i := 0; i < 50; i++ {
		reasons, used = appendBoundedReason(reasons, used, strings.Repeat("y", 80))
		joined := strings.Join(reasons, feedbackReasonSep)
		if n := utf8.RuneCountInString(joined); n > maxFeedbackCommentChars {
			t.Fatalf("after %d reasons the joined text is %d characters; the budget is %d",
				i+1, n, maxFeedbackCommentChars)
		}
		if used != utf8.RuneCountInString(joined) {
			t.Fatalf("tracked length %d != joined length %d", used, utf8.RuneCountInString(joined))
		}
	}
	if len(reasons) == 0 {
		t.Error("no reason survived")
	}
}

func TestAppendBoundedReason_TruncatesOnACharacterBoundary(t *testing.T) {
	// Truncating bytes would split a multibyte character and put a replacement
	// character into the prompt.
	reasons, used := appendBoundedReason(nil, 0, strings.Repeat("字", maxFeedbackCommentChars*2))
	joined := strings.Join(reasons, feedbackReasonSep)
	if utf8.RuneCountInString(joined) != maxFeedbackCommentChars {
		t.Errorf("kept %d characters, want %d", utf8.RuneCountInString(joined), maxFeedbackCommentChars)
	}
	if !utf8.ValidString(joined) {
		t.Error("truncation split a character")
	}
	if used != maxFeedbackCommentChars {
		t.Errorf("tracked length = %d, want %d", used, maxFeedbackCommentChars)
	}
}

func TestBuildFeedbackSummaries_CapsTheBlockAndKeepsRealFindingsFirst(t *testing.T) {
	// A rating can be left on any target id the API accepted. The prompt block
	// is fixed context, so it is bounded — and a target that names nothing may
	// never push out one that names a real finding.
	entries := []database.FeedbackEntry{
		// The two real findings, deliberately last in the input order.
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-high", Rating: "dislike"},
	}
	fabricated := make([]database.FeedbackEntry, 0, 200)
	for i := 0; i < 200; i++ {
		fabricated = append(fabricated, database.FeedbackEntry{
			DiscoveryID: "disc-1", TargetType: "insight",
			TargetID: fmt.Sprintf("made-up-%03d", i), Rating: "dislike",
		})
	}
	got := buildFeedbackSummaries(feedbackTestDiscoveries(), append(fabricated, entries...))

	if len(got) > maxFeedbackSummaries {
		t.Fatalf("summaries = %d, want at most %d", len(got), maxFeedbackSummaries)
	}
	names := make(map[string]bool, len(got))
	for _, s := range got {
		names[s.InsightName] = true
	}
	for _, want := range []string{"Insight A", "Fix delivery delays"} {
		if !names[want] {
			t.Errorf("%q was pushed out of the prompt by targets that name nothing", want)
		}
	}
	// The real findings sort first, so they are the first entries.
	if got[0].InsightName != "Insight A" || got[1].InsightName != "Fix delivery delays" {
		t.Errorf("order = %q, %q — resolved findings should lead", got[0].InsightName, got[1].InsightName)
	}
}

func TestBuildFeedbackSummaries_KeepsTheNewestFeedbackWhenCapping(t *testing.T) {
	// The rows arrive in no particular order (ListByDiscoveryIDs issues an
	// unsorted Find), while `discoveries` is newest-first. A reader's latest
	// correction is the one the next run most needs to hear, so it must not be
	// crowded out by a full cap's worth of older ratings.
	discoveries := []*models.DiscoveryResult{
		// Newest first, as the caller supplies them.
		{ID: "disc-new", Insights: []models.Insight{{ID: "ins-new", Name: "Just corrected"}}},
		{ID: "disc-old", Insights: func() []models.Insight {
			out := make([]models.Insight, 0, 40)
			for i := 0; i < 40; i++ {
				out = append(out, models.Insight{
					ID:   fmt.Sprintf("ins-old-%02d", i),
					Name: fmt.Sprintf("Older finding %02d", i),
				})
			}
			return out
		}()},
	}

	// Every older rating first in the input, the new one last.
	entries := make([]database.FeedbackEntry, 0, 41)
	for i := 0; i < 40; i++ {
		entries = append(entries, database.FeedbackEntry{
			DiscoveryID: "disc-old", TargetType: "insight",
			TargetID: fmt.Sprintf("ins-old-%02d", i), Rating: "like",
		})
	}
	entries = append(entries, database.FeedbackEntry{
		DiscoveryID: "disc-new", TargetType: "insight", TargetID: "ins-new",
		Rating: "dislike", Comment: "this one is wrong",
	})

	got := buildFeedbackSummaries(discoveries, entries)
	if len(got) != maxFeedbackSummaries {
		t.Fatalf("summaries = %d, want %d", len(got), maxFeedbackSummaries)
	}
	if got[0].InsightName != "Just corrected" {
		t.Errorf("first summary = %q, want the newest discovery's", got[0].InsightName)
	}
	var found bool
	for _, s := range got {
		if s.InsightName == "Just corrected" && s.Comment == "this one is wrong" {
			found = true
		}
	}
	if !found {
		t.Error("the newest correction was dropped by the cap")
	}
}

func TestBuildFeedbackSummaries_OrderIsStableAcrossRuns(t *testing.T) {
	// Same rows twice must render the same way, or the prompt churns between
	// runs for no reason.
	discoveries := feedbackTestDiscoveries()
	entries := []database.FeedbackEntry{
		{DiscoveryID: "disc-1", TargetType: "insight", TargetID: "ins-a", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-high", Rating: "like"},
		{DiscoveryID: "disc-1", TargetType: "recommendation", TargetID: "rec-low", Rating: "dislike"},
	}
	first := buildFeedbackSummaries(discoveries, entries)
	second := buildFeedbackSummaries(discoveries, entries)
	if len(first) != len(second) {
		t.Fatalf("lengths differ: %d vs %d", len(first), len(second))
	}
	for i := range first {
		if first[i].InsightName != second[i].InsightName {
			t.Errorf("entry %d: %q then %q", i, first[i].InsightName, second[i].InsightName)
		}
	}
}
