/**
 * @jest-environment jsdom
 */

/**
 * The business view is read-only (#519), and these are the assertions that
 * keep it so: a finding's detail shows the verdict and its claims without
 * offering to re-run anything, and a citation inside the view stays inside the
 * view instead of bouncing the reader into the full dashboard.
 *
 * The two writes it does keep are the reader's own shelf — the bookmark, and
 * the read mark set on open — and both are asserted here too, because "no
 * writes" is not the claim.
 */

import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import FindingDetail from '@/components/business/findings/FindingDetail';
import ChatDock, { ChatDockProvider } from '@/components/business/chat/ChatDock';
import { businessFindingHref } from '@/lib/business/finding-links';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding } from '@/lib/business/finding';

// The full view's way in is shown to admins only (lib/role reads the session).
jest.mock('@/lib/role', () => ({ useRole: () => ({ loading: false, isAdmin: true }) }));

let mockQuery = new URLSearchParams();
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  usePathname: () => '/b/insights/i1',
  useParams: () => ({ insightId: 'i1' }),
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  useSearchParams: () => mockQuery,
}));

// What the server will take from this reader: the enqueue endpoint is a
// member's, and the view must not offer what it would refuse.
// 'member', 'viewer', or 'unresolved' — /me has not answered yet, where the
// provider reports admin so a deployment without identity is never locked
// out of its own dashboard.
let mockRole = 'member';
// Permissions the org has taken from this reader's role.
let mockRevoked: string[] = [];
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    // A permission the org took away is refused; otherwise the role's
    // defaults decide, which is the tier the action falls back to.
    can: (perm: string, fallback = 'viewer') =>
      !mockRevoked.includes(perm)
      && (mockRole === 'unresolved' || fallback === 'viewer' || (fallback === 'member' && mockRole === 'member')),
    resolved: mockRole !== 'unresolved',
    hasRole: (min: string) =>
      mockRole === 'unresolved' ? true : mockRole === 'member' && min !== 'admin',
  }),
}));

const mockMarkRead = jest.fn();
let readIds = new Set<string>();
jest.mock('@/lib/readState', () => ({
  useReadSet: () => readIds,
  markRead: (...args: unknown[]) => mockMarkRead(...args),
}));

const enqueueValidateInsight = jest.fn().mockResolvedValue({ id: 'job-1', status: 'pending' });
// The jobs for this finding, newest first, and the run that holds the verdict
// one of them wrote.
let mockJobs: unknown[] = [];
// What the API reports for this run — one entry per rated finding, carrying
// this reader's own rating and the totals (platform#609).
let mockFeedback: unknown[] = [];
// Set by the one test that needs the read to land after the write.
let mockFeedbackPromise: Promise<unknown[]> | null = null;
const submitFeedback = jest.fn();
const withdrawFeedback = jest.fn();
let mockRun: unknown = { id: 'd1', insights: [], recommendations: [] };
const listValidationJobs = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    listsContaining: jest.fn().mockResolvedValue([]),
    listBookmarkLists: jest.fn().mockResolvedValue([]),
    getAskSuggestions: jest.fn().mockResolvedValue({ questions: [] }),
    enqueueValidateInsight: (...args: unknown[]) => enqueueValidateInsight(...args),
    enqueueValidateRecommendation: jest.fn().mockResolvedValue({ id: 'job-2', status: 'pending' }),
    listValidationJobs: (...args: unknown[]) => {
      listValidationJobs(...args);
      return Promise.resolve(mockJobs);
    },
    getDiscoveryById: () => Promise.resolve(mockRun),
    listFeedback: () => mockFeedbackPromise ?? Promise.resolve(mockFeedback),
    submitFeedback: (...args: unknown[]) => submitFeedback(...args),
    withdrawFeedback: (...args: unknown[]) => withdrawFeedback(...args),
  },
  // Module-level exports the card uses to keep a comment inside the bound
  // the server enforces.
  clampToCodePoints: (value: string) => value,
  MAX_FEEDBACK_COMMENT_LEN: 2000,
}));

// Files in a chat: on, for the chat bar's +.
jest.mock('@/lib/ask-attachments-api', () => ({
  ...jest.requireActual('@/lib/ask-attachments-api'),
  askAttachmentsApi: {
    config: jest.fn().mockResolvedValue({
      enabled: true, max_files: 10, max_file_bytes: 50 << 20, max_session_bytes: 100 << 20, accept_extensions: ['.csv', '.pdf'],
    }),
    list: jest.fn().mockResolvedValue([]),
    upload: jest.fn(),
    remove: jest.fn(),
  },
}));

let mockBusiness: unknown;
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => mockBusiness,
}));

/** What the API answers for one rated finding, this reader's rating inside. */
function entry(mine: Record<string, unknown> | null, others = 0) {
  const liked = mine?.rating === 'like';
  return {
    discovery_id: 'd1',
    target_type: 'insight',
    target_id: 'i1',
    mine,
    likes: (liked ? 1 : 0) + others,
    dislikes: mine && !liked ? 1 : 0,
  };
}

const INSIGHT: BusinessFinding = {
  id: 'i1',
  kind: 'insight',
  headline: 'Repeat buyers are churning in the south',
  description: 'Repeat purchase rate fell 14% quarter on quarter in the southern region.',
  severity: 'critical',
  analysisArea: 'customer_retention',
  confidence: 0.82,
  discoveryId: 'd1',
  actions: [],
  relatedInsightIds: [],
  observedAt: '2026-11-01T00:00:00Z',
  validation: {
    combined: 'confirmed',
    verifier: {
      doc_id: 'i1',
      doc_kind: 'insight',
      mode: 'verifier',
      claims_considered: ['repeat purchase rate fell 14%'],
      claim_verdicts: [
        {
          claim_text: 'Repeat purchase rate fell 14% quarter on quarter',
          claim_kind: 'quantitative',
          is_headline: true,
          status: 'confirmed',
          reasoning: 'The warehouse returned 13.9%.',
          evidence: { kind: 'query', detail: '', rows: [] } as never,
        },
      ],
      overall: 'confirmed',
      overall_reason: 'Every claim matched.',
      lookups_used: 1,
      queries_issued: 1,
      step_reads_used: 0,
      llm_tokens_in: 0,
      llm_tokens_out: 0,
      duration_millis: 10,
    },
  },
};

/** The same insight, as the scoring engine grades one (epic #453). */
const GRADED = {
  confidence_band: 'high' as const,
  confidence_docks: [],
  magnitude_score: 0.5,
  severity_band: 'high' as const,
  severity_score: 1,
  severity_driver: {
    kind: 'share' as const,
    quantified: true,
    figure: { display: '34.0%' },
  },
  priority_tier: 'critical' as const,
  engine_version: 3,
};

function businessValue(insights: BusinessFinding[], project: unknown = { id: '6a8f4e5c3ac07d0f268a2bc1', name: 'Acme' }) {
  return {
    projectId: '6a8f4e5c3ac07d0f268a2bc1',
    project,
    projects: [],
    projectsLoading: false,
    projectsError: null,
    selectProject: jest.fn(),
    reloadProjects: jest.fn(),
    insights: followedBy(EMPTY_SET, insights, { complete: true, consumed: insights.length, unreadable: 0 }),
    recommendations: EMPTY_SET,
    findingsLoading: false,
    findingsError: null,
    errorFor: () => null,
    loadingFor: () => false,
    loadMore: jest.fn(),
    reloadFindings: jest.fn(),
    threads: [],
    threadsError: null,
    reloadThreads: jest.fn(),
    me: null,
    identityResolved: true,
    signedIn: true,
  };
}

function renderDetail(insights?: BusinessFinding[]) {
  // A caller passing its own list re-seeds the provider: the detail reads the
  // finding out of it, so a graded fixture has to go in before the render.
  if (insights) mockBusiness = businessValue(insights);
  return render(
    <MantineProvider>
      <FindingDetail kind="insight" findingId="i1" />
    </MantineProvider>,
  );
}

beforeEach(() => {
  readIds = new Set<string>();
  mockMarkRead.mockClear();
  mockBusiness = businessValue([INSIGHT]);
  mockQuery = new URLSearchParams();
  mockRole = 'member';
  mockRevoked = [];
  mockJobs = [];
  mockFeedback = [];
  mockFeedbackPromise = null;
  submitFeedback.mockReset();
  submitFeedback.mockImplementation(
    (_run: string, body: { rating: string; comment?: string; target_type: string }) =>
      Promise.resolve(entry({ ...body, id: 'f1' })),
  );
  withdrawFeedback.mockReset();
  withdrawFeedback.mockImplementation(() =>
    Promise.resolve({
      discovery_id: 'd1',
      target_type: 'insight',
      target_id: 'i1',
      mine: null,
      likes: 0,
      dislikes: 0,
    }),
  );
  mockRun = { id: 'd1', insights: [], recommendations: [] };
  enqueueValidateInsight.mockClear();
  // Reset, not clear: a test that makes the job read throw must not leave
  // that behind for the next one.
  listValidationJobs.mockReset();
});

describe('a finding’s detail', () => {
  it('shows what it is, how urgent, and whether it was checked', () => {
    renderDetail();
    expect(screen.getByText(INSIGHT.headline)).toBeInTheDocument();
    // The model's own word, marked: nothing derived a band for this one.
    expect(screen.getByTestId('b-detail-legacy-word')).toHaveTextContent('Critical *');
    expect(screen.getByTestId('b-detail-legacy-word')).toHaveAttribute(
      'title',
      expect.stringContaining('before severity was derived'),
    );
    expect(screen.getByTestId('b-detail-verdict')).toHaveTextContent('Confirmed');
  });

  it('shows the grade the engine derived as plain words, and none of how it was ranked', () => {
    // The three axes, as facts under the title. How they were derived is
    // technical, and the business view leaves it out (Can, 21 Dec); it is
    // in the full view.
    renderDetail([{ ...INSIGHT, scoring: GRADED }]);
    expect(screen.getByTestId('b-detail-priority')).toHaveTextContent('Act now');
    expect(screen.getByTestId('b-detail-severity')).toHaveTextContent('Severity high');
    expect(screen.getByTestId('b-detail-confidence')).toHaveTextContent('Confidence high');
    expect(screen.queryByTestId('b-detail-ranking')).not.toBeInTheDocument();
    const page = screen.getByTestId('b-finding-detail');
    for (const forbidden of ['How it was ranked', 'Top of the list', 'Show the calculation', 'Magnitude', 'Base', 'engine v']) {
      expect([forbidden, page.textContent?.includes(forbidden) ?? false]).toEqual([
        forbidden,
        false,
      ]);
    }
  });

  it('keeps the model’s severity word where only confidence was graded', () => {
    // An earlier engine version scored that axis and no other. The branch is
    // the stored severity BAND, never "is there a scoring block" — read the
    // block and this page drops the one thing saying how big the finding is,
    // while its own card in the list still shows it.
    renderDetail([{ ...INSIGHT, scoring: { confidence_band: 'medium', engine_version: 1 } }]);
    expect(screen.getByTestId('b-detail-confidence')).toHaveTextContent('Confidence medium');
    expect(screen.queryByTestId('b-detail-severity')).toBeNull();
    expect(screen.getByTestId('b-finding-detail')).toHaveTextContent('Critical');
  });

  it('drops the affected count, and the model’s own percentage once graded', () => {
    // An integer the analysis model writes about its own finding, with no
    // denominator anywhere in a run to turn it into a share — gone from the
    // dashboard's lists and detail pages for the same reason. And a raw
    // confidence percentage beside a derived confidence BAND is two answers
    // of different kinds to one question.
    renderDetail([{ ...INSIGHT, scoring: GRADED }]);
    const page = screen.getByTestId('b-finding-detail');
    expect(page.textContent).not.toContain('affected');
    expect(page.textContent).not.toContain('% confidence');
  });

  it('keeps the model’s own percentage where nothing derived one', () => {
    // On a document from before the scorer it is all there is.
    renderDetail();
    expect(screen.getByTestId('b-finding-detail').textContent).toContain('82% confidence');
  });

  it('offers no write action on the project', () => {
    renderDetail();
    const labels = screen
      .getAllByRole('button')
      .concat(screen.getAllByRole('link'))
      .map((el) => (el.textContent ?? '').toLowerCase());
    for (const forbidden of [
      'regenerate',
      'edit',
      'delete',
      'approve',
      'reject',
      'apply',
      'save changes',
      'rerun',
    ]) {
      expect(labels.some((label) => label.includes(forbidden))).toBe(false);
    }
  });

  it('marks a finding read for a member, and asks nothing for a viewer', async () => {
    // `POST /projects/{id}/reads` is a member's route; the store rolls a
    // refused mark back, so asking bought a 403 on every finding a viewer
    // opened and nothing else.
    renderDetail();
    await waitFor(() => expect(mockMarkRead).toHaveBeenCalled());
    mockMarkRead.mockClear();
    mockRole = 'viewer';
    renderDetail();
    await screen.findAllByTestId('b-finding-detail');
    expect(mockMarkRead).not.toHaveBeenCalled();
  });

  it('offers the bookmark to a member', async () => {
    renderDetail();
    expect(await screen.findByTestId('b-save-to-list')).toHaveTextContent('Save to list');
  });

  it('does not offer it to a viewer', async () => {
    // Every write on a list is a member's (`POST /projects/{id}/lists` and
    // the rest); only the reads are a viewer's. A viewer handed the control
    // gets a refusal and nothing else.
    mockRole = 'viewer';
    renderDetail();
    await screen.findByTestId('b-finding-detail');
    expect(screen.queryByTestId('b-save-to-list')).not.toBeInTheDocument();
  });

  it('does not offer to check a finding that has a verdict', () => {
    // The one write beyond the reader's own shelf is asking for a check, and
    // only where nothing has run.
    renderDetail();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('offers to check one nothing has checked', async () => {
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    // Offered once the server has said nothing is checking it already — not
    // before, or a check someone else started would read as "never checked".
    expect(await screen.findByTestId('b-detail-run-validation')).toBeInTheDocument();
    expect(listValidationJobs).toHaveBeenCalledWith('d1', 'insight', 'i1');
  });

  it('does not offer it when there is no run to attach the check to', () => {
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined, discoveryId: undefined }]);
    renderDetail();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('does not offer it to a reader the server would refuse', async () => {
    // The enqueue endpoint takes a member. A viewer gets the finding, not an
    // invitation to a 403.
    mockRole = 'viewer';
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('does not offer it before it knows who the reader is', async () => {
    // The permission provider reports admin until /me answers. Offering the
    // write on that is how a viewer gets a button and then a 403.
    mockRole = 'unresolved';
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('does not offer it before the project has loaded', async () => {
    // Whether validation is switched on is a fact about the project, and
    // "not loaded yet" is not "switched on".
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }], null);
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('does not offer it on a project with validation switched off', async () => {
    mockBusiness = businessValue(
      [{ ...INSIGHT, validation: undefined }],
      { id: '6a8f4e5c3ac07d0f268a2bc1', name: 'Acme', validation_enabled: false },
    );
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('reports a check already running instead of offering another', async () => {
    // Started here, in another tab, or in the full view — all the same to a
    // reader, and a second job is not what they want.
    mockJobs = [{ id: 'job-1', status: 'running', doc_id: 'i1' }];
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-checking')).toBeInTheDocument();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('shows the verdict a finished check wrote into the run', async () => {
    // The job writes onto the finding EMBEDDED in its discovery; nothing
    // copies it onto the standalone document this view reads. Without going
    // to the run the reader would reload into "not checked" for ever.
    mockJobs = [{ id: 'job-1', status: 'completed', doc_id: 'i1' }];
    mockRun = {
      id: 'd1',
      insights: [{ id: 'i1', validation: { combined: 'rejected' } }],
      recommendations: [],
    };
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-verdict')).toHaveTextContent('Rejected');
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('takes the grade from the same record as the verdict', async () => {
    // A check RE-SCORES what it validated: the confidence axis is derived
    // from the verdict that just changed and the tier is the matrix over it,
    // and both land on the copy embedded in the run. Read one from there and
    // the other from the standalone document and the page says "Rejected"
    // beside the Act now the old verdict earned.
    mockJobs = [{ id: 'job-1', status: 'completed', doc_id: 'i1' }];
    mockRun = {
      id: 'd1',
      insights: [
        {
          id: 'i1',
          validation: { combined: 'rejected' },
          evidence_scoring: {
            ...GRADED,
            confidence_band: 'low',
            priority_tier: 'investigate',
          },
        },
      ],
      recommendations: [],
    };
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined, scoring: GRADED }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-verdict')).toHaveTextContent('Rejected');
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-priority')).toHaveTextContent('Investigate'),
    );
    expect(screen.getByTestId('b-detail-confidence')).toHaveTextContent('Confidence low');
    // The severity half is frozen by that path — a validation run moves
    // neither magnitude nor weight — so it still reads from the stored band.
    expect(screen.getByTestId('b-detail-severity')).toHaveTextContent('Severity high');
  });

  it('does not let an older run’s silence wipe the stored grade', async () => {
    // An older run has no block on its embedded copy, and an undefined there
    // must not wipe what the standalone document does carry.
    mockJobs = [{ id: 'job-1', status: 'completed', doc_id: 'i1' }];
    mockRun = {
      id: 'd1',
      insights: [{ id: 'i1', validation: { combined: 'rejected' } }],
      recommendations: [],
    };
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined, scoring: GRADED }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-verdict')).toHaveTextContent('Rejected');
    expect(screen.getByTestId('b-detail-priority')).toHaveTextContent('Act now');
  });

  it('does not dress a finished check with no verdict as a result', async () => {
    // The job completed and the run's copy still carries the same stamp the
    // list does. Saying "checked" there would be a verdict the data does not
    // have.
    mockJobs = [{ id: 'job-1', status: 'completed', doc_id: 'i1' }];
    mockRun = {
      id: 'd1',
      insights: [{ id: 'i1', validation: { combined: 'skipped_budget_cap' } }],
      recommendations: [],
    };
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-run-validation')).toBeInTheDocument();
  });

  it('does not offer a check for a verdict stored the old way', async () => {
    // Legacy documents carry `status` instead of `combined`, and the badge
    // resolves through it — so ignoring it here would show a verdict and
    // offer to produce one, on the same screen, for the same finding.
    mockBusiness = businessValue([
      { ...INSIGHT, validation: { status: 'confirmed' } as BusinessFinding['validation'] },
    ]);
    renderDetail();
    expect(screen.getByTestId('b-detail-verdict')).toBeInTheDocument();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('treats a run that decided not to check as not checked', async () => {
    // `skipped_budget_cap` on the finding itself is a stamp, not a verdict:
    // the reader is offered the check the run did not run.
    mockBusiness = businessValue([{ ...INSIGHT, validation: { combined: 'skipped_budget_cap' } }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-run-validation')).toBeInTheDocument();
  });

  it('shows a verdict a re-check changed, not the one the document kept', async () => {
    // The finding's own document is written once, by the run that found it.
    // A check run since lives on the run's copy, and a reader looking at a
    // Confirmed badge after somebody re-checked it and got Rejected is
    // looking at the wrong answer.
    mockJobs = [{ id: 'job-2', status: 'completed', doc_id: 'i1' }];
    mockRun = {
      id: 'd1',
      insights: [{ id: 'i1', validation: { combined: 'rejected' } }],
      recommendations: [],
    };
    renderDetail();
    await waitFor(() => expect(screen.getByTestId('b-detail-verdict')).toHaveTextContent('Rejected'));
  });

  it('asks the run nothing more about a verdict no job has touched', async () => {
    // One cheap question (is anything running?) and no second one: the
    // verdict on the document is the run's own.
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.getByTestId('b-detail-verdict')).toHaveTextContent('Confirmed');
  });

  it('shows a verdict an earlier check wrote, even after a later job failed', async () => {
    // The newest job is not evidence that there is no verdict: a check that
    // succeeded before it has already written one onto the run.
    mockJobs = [{ id: 'job-2', status: 'failed', doc_id: 'i1', error: 'worker died' }];
    mockRun = {
      id: 'd1',
      insights: [{ id: 'i1', validation: { combined: 'supported' } }],
      recommendations: [],
    };
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    await waitFor(() => expect(screen.getByTestId('b-detail-verdict')).toHaveTextContent('Supported'));
    expect(screen.queryByText('That check did not finish')).not.toBeInTheDocument();
  });

  it('goes and looks when the server refuses because one is already running', async () => {
    // A 409 from another tab's check. Leaving the offer up invites a third.
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    enqueueValidateInsight.mockRejectedValueOnce(Object.assign(new Error('a check is already running'), { status: 409 }));
    renderDetail();
    (await screen.findByTestId('b-detail-run-validation')).click();
    await waitFor(() => expect(enqueueValidateInsight).toHaveBeenCalled());
    // The status is read again — twice over the life of the screen, which
    // is what turns the refusal into "being checked" when it is one.
    await waitFor(() => expect(listValidationJobs.mock.calls.length).toBeGreaterThan(1));
  });

  it('stops claiming an answer is coming when it can no longer see the check', async () => {
    // Three failed status reads and the watcher gives up. Going on saying
    // "the verdict appears here when it lands" is then untrue — nothing is
    // watching — so the screen says so and offers another look, which asks
    // again rather than queueing a second check.
    mockJobs = [{ id: 'job-1', status: 'running', doc_id: 'i1' }];
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-checking')).toBeInTheDocument();
    listValidationJobs.mockImplementation(() => {
      throw new Error('gateway');
    });
    await waitFor(
      () => expect(screen.getByTestId('b-detail-check-note')).toHaveTextContent('could not be read'),
      { timeout: 10000 },
    );
    expect(screen.getByTestId('b-detail-recheck-status')).toBeInTheDocument();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  }, 15000);

  it('says a check stopped, with the reason, and offers another go', async () => {
    mockJobs = [{ id: 'job-1', status: 'failed', doc_id: 'i1', error: 'warehouse refused the query' }];
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(await screen.findByTestId('b-detail-run-validation')).toHaveTextContent('Check again');
    expect(screen.getByTestId('b-detail-check-note')).toHaveTextContent('warehouse refused the query');
  });

  it('offers nothing while it is still finding out', () => {
    // The first paint must not say "never checked" about a finding a job is
    // already running against.
    mockJobs = [{ id: 'job-1', status: 'running', doc_id: 'i1' }];
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(screen.queryByTestId('b-detail-run-validation')).not.toBeInTheDocument();
  });

  it('asks for the check against the run the finding came from', async () => {
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    (await screen.findByTestId('b-detail-run-validation')).click();
    await waitFor(() => expect(enqueueValidateInsight).toHaveBeenCalledWith('d1', 'i1'));
  });

  it('shows a recommendation as what it is, what to do, who it affects, then what it would change', () => {
    // Can, 22 Dec: the content first, then what to do, who it affects and
    // the expected impact.
    const rec: BusinessFinding = {
      ...INSIGHT,
      id: 'r1',
      kind: 'recommendation',
      headline: 'Win back repeat buyers in the south',
      actions: ['Call the top 50 lapsed buyers'],
      targetSegment: 'Repeat buyers in the southern region',
      expectedImpact: { metric: 'Repeat purchase rate', estimatedImprovement: '+5%', reasoning: 'Lapsed buyers answered calls before.' },
      validation: undefined,
    };
    mockBusiness = { ...businessValue([]), recommendations: followedBy(EMPTY_SET, [rec], { complete: true, consumed: 1, unreadable: 0 }) };
    render(
      <MantineProvider>
        <FindingDetail kind="recommendation" findingId="r1" />
      </MantineProvider>,
    );
    const order = ['b-detail-body', 'b-detail-actions', 'b-detail-segment', 'b-detail-impact'].map((id) => screen.getByTestId(id));
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByTestId('b-detail-cols')).not.toHaveClass('dbx-b-detail-cols');
  });

  it('puts who an insight affects beside its write-up, and keeps a recommendation in one column', () => {
    // Can, 22 Dec: the room the write-up's line length leaves on a wide
    // screen holds who it affects and what to do next — for insights only.
    renderDetail([{ ...INSIGHT, targetSegment: 'Repeat buyers in the south' }]);
    expect(screen.getByTestId('b-detail-cols')).toHaveClass('dbx-b-detail-cols');
    expect(screen.getByTestId('b-detail-side')).toContainElement(screen.getByTestId('b-detail-segment'));
    expect(screen.getByTestId('b-detail-side')).not.toContainElement(screen.getByTestId('b-detail-body'));
  });

  it('renders the write-up with this view’s tokens', () => {
    // The dashboard's Markdown renderer colours its own text with the full
    // view's tokens, which are anchored at :root — where this view's dark
    // palette is not. Without the mapping the body is near-black on
    // near-black, which a unit test can only catch as the missing class.
    renderDetail();
    expect(screen.getByTestId('b-detail-body').querySelector('.dbx-b-embed')).not.toBeNull();
  });

  it('shows no claim-by-claim table', () => {
    // A reader deciding what to do wants the verdict, not the working: the
    // table belongs to the operator's view.
    renderDetail();
    expect(screen.queryByTestId('b-detail-claims')).not.toBeInTheDocument();
  });

  it('asks about this finding from the chat bar under it', async () => {
    render(
      <MantineProvider>
        <ChatDockProvider>
          <FindingDetail kind="insight" findingId="i1" />
          <ChatDock pathname="/b/insights/i1" />
        </ChatDockProvider>
      </MantineProvider>,
    );
    const box = await screen.findByPlaceholderText('Ask about this insight');
    await userEvent.type(box, 'Why Izmir?{Enter}');
    expect(mockPush).toHaveBeenCalledTimes(1);
    const to = String(mockPush.mock.calls[0][0]);
    expect(to).toContain('seed_type=insight');
    expect(to).toContain('seed_id=i1');
    expect(to).toContain('q=Why%20Izmir%3F');
  });

  it('names the finding above the chat bar, and takes files picked there to its chat', async () => {
    // Can, 22 Dec: the bar is the chat's own box — + included — and on a
    // finding it says which one, as the full view does.
    mockPush.mockClear();
    render(
      <MantineProvider>
        <ChatDockProvider>
          <FindingDetail kind="insight" findingId="i1" />
          <ChatDock pathname="/b/insights/i1" />
        </ChatDockProvider>
      </MantineProvider>,
    );
    expect(await screen.findByTestId('b-dock-about')).toHaveTextContent('Asking about: Repeat buyers are churning in the south');
    await userEvent.type(screen.getByPlaceholderText('Ask about this insight'), 'Compare with this');
    await screen.findByTestId('b-chat-attach');
    await userEvent.upload(screen.getByTestId('b-chat-attach-input'), new File(['a,b'], 'q3.csv', { type: 'text/csv' }));
    // The finding's own chat, with nothing asked yet: the reader sends.
    expect(mockPush).toHaveBeenCalledTimes(1);
    const to = String(mockPush.mock.calls[0][0]);
    expect(to).toContain('seed_type=insight');
    expect(to).toContain('seed_id=i1');
    expect(to).not.toContain('q=');
  });

  it('offers its suggested questions as pills that fill the chat bar', async () => {
    // Can, 22 Dec: suggested questions are pills, as in the full view.
    const { api } = jest.requireMock('@/lib/api') as { api: { getAskSuggestions: jest.Mock } };
    api.getAskSuggestions.mockResolvedValueOnce({ questions: ['Why Izmir?', 'Since when?'] });
    mockPush.mockClear();
    render(
      <MantineProvider>
        <ChatDockProvider>
          <FindingDetail kind="insight" findingId="i1" />
          <ChatDock pathname="/b/insights/i1" />
        </ChatDockProvider>
      </MantineProvider>,
    );
    await userEvent.click(await screen.findByTestId('b-dock-suggestions-toggle'));
    const pills = screen.getAllByTestId('b-dock-suggestion');
    expect(pills.map((p) => p.textContent)).toEqual(['Why Izmir?', 'Since when?']);
    for (const p of pills) expect(p).toHaveClass('dbx-b-pill');
    await userEvent.click(pills[0]);
    expect(screen.getByPlaceholderText('Ask about this insight')).toHaveValue('Why Izmir?');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('marks it read on open — one of the two writes it keeps', () => {
    renderDetail();
    expect(mockMarkRead).toHaveBeenCalledWith('6a8f4e5c3ac07d0f268a2bc1', 'insight', 'i1');
  });

  it('does not re-mark one already read', () => {
    readIds = new Set(['i1']);
    renderDetail();
    expect(mockMarkRead).not.toHaveBeenCalled();
  });

  it('keeps its links inside the business view', () => {
    renderDetail();
    for (const link of screen.getAllByRole('link')) {
      expect(link.getAttribute('href')?.startsWith('/b')).toBe(true);
    }
  });
});

describe('what the reader thinks of it', () => {
  // Asked for prominently: it is the signal that tells discovery whether it
  // is producing anything worth reading.
  it('asks, on the finding itself', async () => {
    renderDetail();
    expect(await screen.findByTestId('b-detail-feedback')).toHaveTextContent('Was this useful?');
    expect(screen.getByTestId('b-feedback-like')).toBeInTheDocument();
    expect(screen.getByTestId('b-feedback-dislike')).toBeInTheDocument();
  });

  it('asks nothing of a reader whose role may not give feedback', async () => {
    mockRevoked = ['feedback.give'];
    renderDetail();
    // The finding itself still renders; only the question is withheld.
    await screen.findByTestId('b-detail-body');
    expect(screen.queryByTestId('b-detail-feedback')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-feedback-like')).not.toBeInTheDocument();
  });

  it('records a thumbs up at once', async () => {
    renderDetail();
    (await screen.findByTestId('b-feedback-like')).click();
    await waitFor(() =>
      expect(submitFeedback).toHaveBeenCalledWith('d1', expect.objectContaining({
        target_type: 'insight',
        target_id: 'i1',
        rating: 'like',
      })),
    );
  });

  it('asks what was wrong before it records a thumbs down', async () => {
    // "Not useful" with no reason is a number nobody can act on.
    renderDetail();
    (await screen.findByTestId('b-feedback-dislike')).click();
    const note = await screen.findByTestId('b-feedback-note');
    expect(submitFeedback).not.toHaveBeenCalled();
    await userEvent.type(note, 'the number is wrong');
    screen.getByTestId('b-feedback-send').click();
    await waitFor(() =>
      expect(submitFeedback).toHaveBeenCalledWith('d1', expect.objectContaining({
        rating: 'dislike',
        comment: 'the number is wrong',
      })),
    );
  });

  it('sends one rating however hard Enter is pressed', async () => {
    // The Send button is disabled while a rating is in flight; Enter in the
    // note box is a second way in. Two upserts of the same shared rating
    // race, and the comment the reader edited away can be the one that
    // lands last and wins.
    let answer: (value: unknown) => void = () => {};
    submitFeedback.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    renderDetail();
    (await screen.findByTestId('b-feedback-dislike')).click();
    const note = await screen.findByTestId('b-feedback-note');
    await userEvent.type(note, 'the number is wrong{Enter}');
    await waitFor(() => expect(submitFeedback).toHaveBeenCalledTimes(1));
    await userEvent.type(note, ' — or is it{Enter}');
    expect(submitFeedback).toHaveBeenCalledTimes(1);
    answer(entry({ rating: 'dislike', comment: 'the number is wrong' }));
  });

  it('sends it without a reason when none is given', async () => {
    renderDetail();
    (await screen.findByTestId('b-feedback-dislike')).click();
    (await screen.findByTestId('b-feedback-send')).click();
    await waitFor(() =>
      expect(submitFeedback).toHaveBeenCalledWith('d1', expect.objectContaining({
        rating: 'dislike',
        comment: undefined,
      })),
    );
  });

  it('shows the reader their OWN rating, and says how many others rated it', async () => {
    // Since platform#609 a rating belongs to its author, so the card can
    // say "you" and mean it — and the totals are everyone else's, which is
    // a different fact and shown as one.
    mockFeedback = [entry({ id: 'f1', rating: 'like', comment: 'useful' }, 2)];
    renderDetail();
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('You marked this useful'),
    );
    expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('useful');
    expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('2 colleagues have also rated it');
  });

  it('takes a rating back when the same thumb is clicked again', async () => {
    // Which the reader could not do at all before: removing one took an
    // admin. The server keys the delete on the caller, so it can only ever
    // reach their own.
    mockFeedback = [entry({ id: 'f1', rating: 'like' })];
    renderDetail();
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('You marked this useful'),
    );
    screen.getByTestId('b-feedback-like').click();
    await waitFor(() =>
      expect(withdrawFeedback).toHaveBeenCalledWith('d1', { target_type: 'insight', target_id: 'i1' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('Was this useful?'),
    );
    expect(submitFeedback).not.toHaveBeenCalled();
  });

  it('replaces it with the other answer', async () => {
    mockFeedback = [entry({ id: 'f1', rating: 'like', comment: '' })];
    renderDetail();
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('You marked this useful'),
    );
    screen.getByTestId('b-feedback-dislike').click();
    (await screen.findByTestId('b-feedback-send')).click();
    await waitFor(() =>
      expect(submitFeedback).toHaveBeenCalledWith('d1', expect.objectContaining({ rating: 'dislike' })),
    );
  });

  it('does not let a slow first read undo a vote just sent', async () => {
    // The initial list can answer after the write that followed it, and an
    // answer from before the vote would put the old rating back on screen.
    let settleList: (rows: unknown[]) => void = () => {};
    mockFeedbackPromise = new Promise((resolve) => { settleList = resolve; });
    renderDetail();
    (await screen.findByTestId('b-feedback-like')).click();
    await waitFor(() => expect(submitFeedback).toHaveBeenCalled());
    settleList([]);
    await waitFor(() =>
      expect(screen.getByTestId('b-detail-feedback')).toHaveTextContent('You marked this useful'),
    );
  });

  it('is offered to a viewer, which is what most readers here are', async () => {
    // It used to be hidden from them: the route took a member, so thumbs
    // would only ever have answered 403. platform#609 moved the floor to
    // `viewer` — the reader is reacting to a finding, not configuring
    // anything — and this view is where that matters most.
    mockRole = 'viewer';
    renderDetail();
    await waitFor(() => expect(listValidationJobs).toHaveBeenCalled());
    expect(screen.getByTestId('b-detail-feedback')).toBeInTheDocument();
    expect(screen.getByTestId('b-feedback-like')).toBeInTheDocument();
  });
});

describe('moving through the list it came from', () => {
  // Three insights, two of them critical: enough for the filtered list to be
  // a different list from the loaded one.
  const CRITICAL_2: BusinessFinding = { ...INSIGHT, id: 'i2', headline: 'Second critical' };
  const LOW: BusinessFinding = { ...INSIGHT, id: 'i3', headline: 'A low one', severity: 'low' };

  beforeEach(() => {
    mockBusiness = businessValue([INSIGHT, LOW, CRITICAL_2]);
  });

  it('steps along the whole list when nothing was filtered', () => {
    renderDetail();
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    // Most severe first, so the next one is the other critical.
    // The project, then the filter the reader is inside.
    expect(screen.getByTestId('b-detail-next').getAttribute('href')).toBe(
      '/b/insights/i2?p=6a8f4e5c3ac07d0f268a2bc1',
    );
  });

  it('steps along the FILTERED list, and counts it', () => {
    // Opened from /b/insights?severity=critical: Next must not walk out of
    // the list the reader is working through, and "1 of 3" would be counting
    // a list they are not looking at.
    mockQuery = new URLSearchParams('severity=critical');
    renderDetail();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    const next = screen.getByTestId('b-detail-next');
    expect(next.getAttribute('href')).toBe(
      '/b/insights/i2?p=6a8f4e5c3ac07d0f268a2bc1&severity=critical',
    );
    // And the way back is the list they left, not the whole project.
    expect(screen.getByText(/All insights/).closest('a')?.getAttribute('href'))
      .toBe('/b/insights?severity=critical');
  });

  it('carries a checked filter the same way', () => {
    mockQuery = new URLSearchParams('checked=true');
    renderDetail();
    // Only the two with a confirmed verdict are in that list; the low one
    // has one too, so the count is the filtered count either way.
    expect(screen.getByTestId('b-detail-next').getAttribute('href')).toContain('checked=true');
  });

  it('offers no step at the end of the filtered list', () => {
    mockQuery = new URLSearchParams('severity=low');
    renderDetail();
    // One match, so there is nothing to step to — and the controls are not
    // rendered at all for a list of one.
    expect(screen.queryByTestId('b-detail-next')).not.toBeInTheDocument();
    expect(screen.queryByTestId('b-detail-next-end')).not.toBeInTheDocument();
  });

  it('says nothing about position when the filter excludes this finding', () => {
    // A stale link: the filter says critical, this finding is not. Better no
    // counter than one that counts a list this finding is not in.
    mockQuery = new URLSearchParams('severity=medium');
    renderDetail();
    expect(screen.queryByTestId('b-detail-next')).not.toBeInTheDocument();
  });
});

describe('a verdict badge', () => {
  it('says nothing at all about a finding that was never checked', () => {
    // A project with validation switched off would otherwise carry an
    // "Unverified" pill on every card, which is noise, not information.
    mockBusiness = businessValue([{ ...INSIGHT, validation: undefined }]);
    renderDetail();
    expect(screen.queryByTestId('b-detail-verdict')).not.toBeInTheDocument();
  });

  it('is a caution, not a failure, where the claims could not be checked', () => {
    mockBusiness = businessValue([{ ...INSIGHT, validation: { combined: 'unverifiable' } }]);
    renderDetail();
    expect(screen.getByTestId('b-detail-verdict')).toHaveTextContent('Unverifiable');
  });
});

describe('businessFindingHref', () => {
  it('addresses a finding by its own id', () => {
    expect(businessFindingHref({ type: 'insight', id: 'i1' })).toBe('/b/insights/i1');
    expect(businessFindingHref({ type: 'recommendation', id: 'r1' })).toBe('/b/recommendations/r1');
  });

  it('refuses to link a citation with no business screen', () => {
    // A knowledge-source chunk has no finding to open and the business view
    // does not serve knowledge sources, so the caller names the source
    // instead of linking to a page that would explain it needs the full view.
    expect(businessFindingHref({ type: 'source_chunk', id: 'c1' })).toBeNull();
    expect(businessFindingHref({ type: 'something-new', id: 'x' })).toBeNull();
  });
});
