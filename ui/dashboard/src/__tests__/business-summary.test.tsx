/**
 * @jest-environment jsdom
 */

/**
 * An executive summary opened in the business view (#519).
 *
 * A summary is addressed by the discovery run it was written for, and no /b
 * route carries a project — so a link to one can arrive before this reader
 * has a project at all. The document names its own, and these are the three
 * ways that can go: adopt it, say so when there is none to adopt, and refuse
 * to render one from another project.
 */

import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import SummaryReader, {
  latestReadablePerRun,
  newestReadable,
} from '@/components/business/SummaryReader';
import type { VersionInfo } from '@/lib/exec-summary-api';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

// The newspaper itself is the full view's renderer and is tested there; this
// records the citation lookup it is handed.
let handedLookup: Record<string, { name?: string }> = {};
jest.mock('@/components/execsummary/Newspaper', () => ({
  __esModule: true,
  default: ({ projectId, lookup }: { projectId: string; lookup: Record<string, { name?: string }> }) => {
    handedLookup = lookup;
    return <div data-testid="newspaper">{projectId}</div>;
  },
}));

// The run behind the summary: what its citations actually point at.
let mockRun: unknown = { id: 'd1', insights: [], recommendations: [] };
jest.mock('@/lib/api', () => ({
  api: {
    getDiscoveryById: () =>
      mockRun === null ? Promise.reject(new Error('run unavailable')) : Promise.resolve(mockRun),
  },
}));

let mockSummary: unknown = null;
let mockStatus = 200;
let mockError: Error | null = null;
jest.mock('@/lib/exec-summary-api', () => ({
  execSummaryApi: {
    get: () =>
      mockError
        ? Promise.reject(mockError)
        : Promise.resolve({ data: mockSummary, status: mockStatus }),
  },
}));

const selectProject = jest.fn();
let mockProjectId: string | null = null;
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: mockProjectId,
    insights: { findings: [] },
    recommendations: { findings: [] },
    selectProject,
  }),
}));

const ACME = '6a8f4e5c3ac07d0f268a2bc1';
const OTHER = '6b8f4e5c3ac07d0f268a2bc2';

function ready(projectId: string | undefined) {
  return {
    id: 's1',
    project_id: projectId,
    discovery_id: 'd1',
    status: 'ready',
    issue: { date: '2026-11-01', title: 'The quarter in review' },
    lead: { headline: 'Churn is up', deck: '', kicker: '' },
  };
}

function renderReader() {
  return render(
    <SummaryReader discoveryId="d1" versions={[]} versionsError={null} />,
  );
}

beforeEach(() => {
  selectProject.mockClear();
  mockProjectId = null;
  mockStatus = 200;
  mockError = null;
  mockSummary = ready(ACME);
  mockRun = { id: 'd1', insights: [], recommendations: [] };
  handedLookup = {};
});

describe('a summary opened without a project', () => {
  it('adopts the project the document was written for', async () => {
    // A colleague's link, or a bookmark, on a deployment with more than one
    // project. The server has already served the document to this reader.
    renderReader();
    await waitFor(() => expect(selectProject).toHaveBeenCalledWith(ACME));
  });

  it('says so when the document names no project', async () => {
    // Everything below needs a project to build its citations against, so
    // without one the content area would simply be blank.
    mockSummary = ready(undefined);
    renderReader();
    expect(await screen.findByTestId('b-summary-no-project')).toBeInTheDocument();
    expect(screen.queryByTestId('newspaper')).not.toBeInTheDocument();
  });
});

describe('the citations of an older summary', () => {
  it('are resolved from the run the summary was written for', async () => {
    // The shell holds the project's newest 50 findings. An older summary
    // cites findings that are not among them, and every one of those would
    // otherwise render as an unknown source.
    mockProjectId = ACME;
    mockRun = {
      id: 'd1',
      insights: [{ id: 'old-1', name: 'Churn rose in the south', severity: 'high' }],
      recommendations: [{ id: 'old-2', title: 'Re-price the bundle' }],
    };
    renderReader();
    await screen.findByTestId('newspaper');
    await waitFor(() => expect(handedLookup['insight::old-1']?.name).toBe('Churn rose in the south'));
    expect(handedLookup['recommendation::old-2']?.name).toBe('Re-price the bundle');
  });

  it('still render what the shell knows when the run cannot be read', async () => {
    mockProjectId = ACME;
    mockRun = null;
    renderReader();
    // The document is readable either way; a citation it cannot resolve
    // names itself instead.
    expect(await screen.findByTestId('newspaper')).toBeInTheDocument();
  });
});

describe('a summary opened with a project', () => {
  it('reads it', async () => {
    mockProjectId = ACME;
    renderReader();
    expect(await screen.findByTestId('newspaper')).toHaveTextContent(ACME);
    expect(selectProject).not.toHaveBeenCalled();
  });

  it('refuses to render one belonging to another project', async () => {
    // Switching projects with a summary open re-reads the same run. Rendering
    // it anyway would show one project's document with the other's citations.
    mockProjectId = OTHER;
    renderReader();
    expect(await screen.findByTestId('b-summary-other-project')).toBeInTheDocument();
    expect(screen.queryByTestId('newspaper')).not.toBeInTheDocument();
  });

  it('renders the document inside the view\u2019s own palette', async () => {
    // The renderer is the full view's and draws from the dashboard's
    // `--db-*` tokens, which are one light palette. Without the mapping the
    // class carries, a reader in dark mode opened a sheet of white paper in
    // a dark room \u2014 which is how it shipped.
    mockProjectId = ACME;
    renderReader();
    const paper = await screen.findByTestId('newspaper');
    expect(paper.closest('.dbx-b-embed')).not.toBeNull();
  });

  it('says a summary still being written is on its way', async () => {
    mockProjectId = ACME;
    mockStatus = 202;
    renderReader();
    expect(await screen.findByTestId('b-summary-generating')).toBeInTheDocument();
  });

  it('shows the failure the server reported', async () => {
    mockProjectId = ACME;
    mockError = new Error('summary service unavailable');
    renderReader();
    expect(await screen.findByTestId('b-summary-error')).toHaveTextContent(
      'summary service unavailable',
    );
  });
});

describe('which summary a run offers, and in which order', () => {
  // The discovery id is an ObjectID and its first four bytes are the run's
  // date, which is how the picker dates a row without a second request.
  function run(hexSeconds: string, over: Partial<VersionInfo> = {}): VersionInfo {
    return {
      id: `v-${hexSeconds}-${over.version ?? 1}`,
      discovery_id: `${hexSeconds}0000000000000000`,
      version: 1,
      status: 'ready',
      language: 'en',
      model: 'm',
      generated_at: '2026-11-01T00:00:00Z',
      generated_by: 'alice',
      ...over,
    };
  }

  const JANUARY = '6a000000';
  const JUNE = '6a800000';

  it('opens the newest summary a reader can actually read', () => {
    const generating = run(JUNE, { status: 'generating' });
    const ready = run(JANUARY);
    // A run still being written would otherwise show a status page while a
    // perfectly good document from last week sat one click away.
    expect(newestReadable([generating, ready])?.discovery_id).toBe(ready.discovery_id);
    // With none readable, the newest opens anyway, so the failure is visible.
    expect(newestReadable([generating])?.discovery_id).toBe(generating.discovery_id);
    expect(newestReadable([])).toBeNull();
  });

  it('offers one row per run, the newest version of it that can be read', () => {
    const failedRetry = run(JUNE, { version: 2, status: 'failed' });
    const good = run(JUNE, { version: 1 });
    const rows = latestReadablePerRun([failedRetry, good]);
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe(1);
  });

  it('orders the rows by when the RUN happened, not by when it was written', () => {
    // The API orders versions by `generated_at`, so regenerating January's
    // summary today puts that run first — and "Older" would then open June.
    const januaryRegenerated = run(JANUARY, { generated_at: '2026-11-30T00:00:00Z' });
    const june = run(JUNE, { generated_at: '2026-06-01T00:00:00Z' });
    const rows = latestReadablePerRun([januaryRegenerated, june]);
    expect(rows.map((r) => r.discovery_id)).toEqual([june.discovery_id, januaryRegenerated.discovery_id]);
  });
});
