/**
 * @jest-environment jsdom
 */

/**
 * The shell's state: which project the business view is reading, and when
 * each list is ready (#519).
 *
 * No /b route carries a project id — the active project is ambient, as it is
 * on the phone — so resolving it correctly is the whole screen. The cases
 * here are the ones that go wrong quietly: a project the first page of the
 * project list does not contain, a project this reader may no longer open,
 * and two findings requests that finish at different times.
 */

import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { BusinessProvider, useBusiness } from '@/components/business/BusinessProvider';
import { forgetSpentLinkParams, spendLinkParams } from '@/lib/business/link-scope';
import { EMPTY_SET, followedBy } from '@/lib/business/finding-set';
import type { BusinessFinding, FindingKind } from '@/lib/business/finding';

// The provider reads the project a link names out of the address.
let mockQuery = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockQuery,
  usePathname: () => '/b',
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

const listProjects = jest.fn();
const getProject = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    listProjects: () => listProjects(),
    getProject: (id: string) => getProject(id),
    getMe: () => Promise.resolve({ sub: 'alice', email: 'a@b.c', org_id: 'o', roles: ['member'] }),
    listAskSessions: () => Promise.resolve([]),
  },
}));

// Each kind resolves when its own promise does, so a test can leave one
// hanging and assert on the other.
let pages: Record<FindingKind, Promise<unknown>>;
const fetched: { project: string; kind: FindingKind; from: number }[] = [];
jest.mock('@/lib/business/findings-api', () => ({
  // One per page, so a single finding is a FULL page and the set is not
  // complete — which is what makes "load more" possible at all here.
  FINDINGS_PAGE_SIZE: 1,
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : 'failed'),
  fetchFindingsPage: (projectId: string, kind: FindingKind, from: number) => {
    fetched.push({ project: projectId, kind, from });
    return pages[kind];
  },
}));

const ACME = '6a8f4e5c3ac07d0f268a2bc1';
const OTHER = '6b8f4e5c3ac07d0f268a2bc2';

function page(findings: BusinessFinding[]) {
  return Promise.resolve({ findings, rowsReturned: findings.length, unreadable: 0 });
}

function insight(id: string): BusinessFinding {
  return {
    id,
    kind: 'insight',
    headline: `Insight ${id}`,
    description: '',
    severity: 'high',
    actions: [],
    relatedInsightIds: [],
  };
}

function Probe() {
  const { projectId, project, projects, loadingFor, insights, recommendations, loadMore, selectProject } =
    useBusiness();
  return (
    <div>
      <button type="button" data-testid="more" onClick={() => loadMore('insight')} />
      <button type="button" data-testid="switch" onClick={() => selectProject(OTHER)} />
      <span data-testid="active">{projectId ?? 'none'}</span>
      <span data-testid="name">{project?.name ?? 'none'}</span>
      <span data-testid="switcher">{projects.map((p) => p.id).join(',')}</span>
      <span data-testid="insights-loading">{String(loadingFor('insight'))}</span>
      <span data-testid="recs-loading">{String(loadingFor('recommendation'))}</span>
      <span data-testid="insights">{insights.findings.length}</span>
      <span data-testid="recs">{recommendations.findings.length}</span>
    </div>
  );
}

function renderWith(initialProjectId: string | null) {
  return render(
    <BusinessProvider initialProjectId={initialProjectId}>
      <Probe />
    </BusinessProvider>,
  );
}

beforeEach(() => {
  mockQuery = new URLSearchParams();
  forgetSpentLinkParams();
  listProjects.mockReset();
  getProject.mockReset();
  pages = { insight: page([]), recommendation: page([]) };
  fetched.length = 0;
  document.cookie = 'dbx_b_project=; max-age=0; path=/';
  // The sets are only read here; the spread keeps the module honest about
  // being used.
  void EMPTY_SET;
  void followedBy;
});

describe('the active project', () => {
  it('keeps one the project list contains', async () => {
    listProjects.mockResolvedValue([{ id: ACME, name: 'Acme' }]);
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Acme'));
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
    expect(getProject).not.toHaveBeenCalled();
  });

  it('picks the only project on a single-project deployment', async () => {
    listProjects.mockResolvedValue([{ id: ACME, name: 'Acme' }]);
    renderWith(null);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(ACME));
  });

  it('asks for one the first page does not list, rather than dropping it', async () => {
    // `listProjects` answers with the 50 newest this reader can open. A
    // project older than that is not gone — and a reader who works in it
    // every day would otherwise be unable to open it at all.
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockResolvedValue({ id: ACME, name: 'Older' });
    renderWith(ACME);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith(ACME));
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Older'));
    // And it belongs in the switcher, or the reader sees every project
    // except the one they are in.
    expect(screen.getByTestId('switcher')).toHaveTextContent(`${OTHER},${ACME}`);
  });

  it('drops one the server refuses', async () => {
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('none'));
    expect(screen.getByTestId('switcher')).toHaveTextContent(OTHER);
  });

  it('keeps one a gateway failure could not answer for', async () => {
    // A 502 or a timeout says nothing about whether this reader may open the
    // project. Dropping it clears the cookie, so even a reload after the API
    // recovered would have lost the selection.
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
    renderWith(ACME);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith(ACME));
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
  });

  it('keeps one whose read failed with no status at all', async () => {
    // A network failure, an abort, a TypeError from the client itself.
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockRejectedValue(new Error('fetch failed'));
    renderWith(ACME);
    await waitFor(() => expect(getProject).toHaveBeenCalledWith(ACME));
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
  });

  it('asks again after a failure that said nothing, and gives up in the end', async () => {
    // "Asked again on the next attempt" described an attempt that never
    // came: nothing in the effect's dependencies changes, so one timeout
    // left the sidebar saying "No project" over a project every screen was
    // happily querying, until the reader reloaded.
    jest.useFakeTimers();
    try {
      listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
      getProject.mockRejectedValue(Object.assign(new Error('bad gateway'), { status: 502 }));
      renderWith(ACME);
      await waitFor(() => expect(getProject).toHaveBeenCalledTimes(1));
      // 1s, then 2s, then 4s — and then it stops, rather than asking for
      // ever about a project that may simply be unreachable.
      for (const wait of [1000, 2000, 4000]) {
        await act(async () => {
          jest.advanceTimersByTime(wait);
        });
      }
      expect(getProject).toHaveBeenCalledTimes(4);
      await act(async () => {
        jest.advanceTimersByTime(60000);
      });
      expect(getProject).toHaveBeenCalledTimes(4);
      // And through all of it the project is kept, never answered as gone.
      expect(screen.getByTestId('active')).toHaveTextContent(ACME);
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks again for a project whose lookup was abandoned', async () => {
    // Leaving an older project while its by-id lookup is in flight used
    // to leave the marker set: coming back by link got no second
    // attempt, so the sidebar said "No project" about a project the
    // screens were using, until a reload.
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockReturnValue(new Promise(() => {}));
    const { unmount } = renderWith(ACME);
    await waitFor(() => expect(getProject).toHaveBeenCalledTimes(1));
    unmount();
    getProject.mockResolvedValue({ id: ACME, name: 'Older' });
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Older'));
  });

  it('asks once, however often it re-renders', async () => {
    listProjects.mockResolvedValue([{ id: OTHER, name: 'Newer' }]);
    getProject.mockResolvedValue({ id: ACME, name: 'Older' });
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Older'));
    expect(getProject).toHaveBeenCalledTimes(1);
  });

  it('trusts the cookie while the list is unknown', async () => {
    // Never resolves: the first paint must still be the right project, or
    // every screen flashes a chooser on load.
    listProjects.mockReturnValue(new Promise(() => {}));
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(ACME));
    expect(getProject).not.toHaveBeenCalled();
  });

  it('does not treat a failed project read as a deployment with no projects', async () => {
    listProjects.mockRejectedValue(new Error('gateway'));
    renderWith(ACME);
    await waitFor(() => expect(listProjects).toHaveBeenCalled());
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
  });
});

describe('when each list is ready', () => {
  it('reports them separately, so one slow request does not hide the other', async () => {
    // The two are different endpoints and different screens. Sharing one flag
    // left a finished Recommendations screen behind a skeleton whenever the
    // insights read was slow.
    listProjects.mockResolvedValue([{ id: ACME, name: 'Acme' }]);
    pages = { insight: new Promise(() => {}), recommendation: page([insight('r1')]) };
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('recs-loading')).toHaveTextContent('false'));
    expect(screen.getByTestId('recs')).toHaveTextContent('1');
    expect(screen.getByTestId('insights-loading')).toHaveTextContent('true');
  });

  it('is not loading anything without a project', async () => {
    listProjects.mockResolvedValue([]);
    renderWith(null);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent('none'));
    expect(screen.getByTestId('insights-loading')).toHaveTextContent('false');
    expect(screen.getByTestId('recs-loading')).toHaveTextContent('false');
  });
});

describe('a project named in the address', () => {
  it('is the active one, whatever the cookie said', async () => {
    // The middleware's redirect sets the cookie, but a client-side
    // navigation never re-runs the layout that reads it — so the
    // destination went on rendering the project the reader was already
    // in. The address says it instead, and this is derived from it.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    mockQuery = new URLSearchParams(`p=${OTHER}`);
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(OTHER));
    expect(screen.getByTestId('name')).toHaveTextContent('Other');
  });

  it('stays selected once the address stops naming it', async () => {
    // An override that lasts only while `p` is in the address is not a
    // selection: opening one of that project's findings, or Ask taking
    // the parameter out, put the reader back in the project they came
    // from — with the answer to their question in the other one.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    mockQuery = new URLSearchParams(`p=${OTHER}`);
    const { rerender } = renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(OTHER));
    mockQuery = new URLSearchParams();
    rerender(
      <BusinessProvider initialProjectId={ACME}>
        <Probe />
      </BusinessProvider>,
    );
    expect(screen.getByTestId('active')).toHaveTextContent(OTHER);
  });

  it('does not show the last project\u2019s findings under its name', async () => {
    // Changing the project without going through `selectProject` left the
    // previous project's cards and conversations on screen under the new
    // project's name — a reader can act on the wrong findings.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    pages = { insight: page([insight('i1')]), recommendation: page([]) };
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('insights')).toHaveTextContent('1'));
    // The address names the other project, and nothing of Acme's survives.
    pages = { insight: new Promise(() => {}) as Promise<unknown>, recommendation: page([]) };
    mockQuery = new URLSearchParams(`p=${OTHER}`);
    renderWith(ACME);
    await waitFor(() => expect(screen.getAllByTestId('active')[1]).toHaveTextContent(OTHER));
    expect(screen.getAllByTestId('insights')[1]).toHaveTextContent('0');
  });

  it('stops being ignored once the address has moved on', async () => {
    // The spend is retired by the next address that is asked about —
    // including the stripped one the switch itself produces. Behind a
    // short-circuit it was never asked there, so it outlived the switch
    // and suppressed a Back that should have restored the project the
    // earlier entry named.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    spendLinkParams(`?p=${OTHER}`);
    // The address right after the switch: no `p` at all.
    mockQuery = new URLSearchParams();
    const { rerender } = renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Acme'));
    // Back, to an entry that names the other project again.
    mockQuery = new URLSearchParams(`p=${OTHER}`);
    rerender(
      <BusinessProvider initialProjectId={ACME}>
        <Probe />
      </BusinessProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(OTHER));
  });

  it('is ignored once the reader has moved on', async () => {
    // The switcher says the link's parameters are spent; without that the
    // address would pull the reader back on the very next render.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    mockQuery = new URLSearchParams(`p=${OTHER}`);
    spendLinkParams(`?p=${OTHER}`);
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Acme'));
    expect(screen.getByTestId('active')).toHaveTextContent(ACME);
  });
});

describe('asking for more findings', () => {
  it('does not leave the next project waiting on the last one', async () => {
    // The lock was per KIND, so a page still in flight for the project the
    // reader left silenced Load more in the project they opened.
    listProjects.mockResolvedValue([
      { id: ACME, name: 'Acme' },
      { id: OTHER, name: 'Other' },
    ]);
    let stuck: (value: unknown) => void = () => {};
    const hanging = new Promise((resolve) => {
      stuck = resolve;
    });
    pages = { insight: page([insight('i1')]), recommendation: page([]) };
    renderWith(ACME);
    await waitFor(() => expect(screen.getByTestId('insights')).toHaveTextContent('1'));

    // A page that never comes back, asked for in Acme.
    pages = { insight: hanging as Promise<unknown>, recommendation: page([]) };
    await act(async () => {
      screen.getByTestId('more').click();
    });
    expect(fetched.filter((f) => f.project === ACME && f.from === 1)).toHaveLength(1);

    // The reader moves on, and asks for more there. The request must go
    // out — with the shared lock it did not, and Load more did nothing
    // until Acme's page landed.
    pages = { insight: page([insight('o1')]), recommendation: page([]) };
    await act(async () => {
      screen.getByTestId('switch').click();
    });
    await waitFor(() => expect(screen.getByTestId('active')).toHaveTextContent(OTHER));
    await waitFor(() => expect(screen.getByTestId('insights')).toHaveTextContent('1'));
    const before = fetched.filter((f) => f.project === OTHER && f.kind === 'insight').length;
    await act(async () => {
      screen.getByTestId('more').click();
    });
    expect(fetched.filter((f) => f.project === OTHER && f.kind === 'insight').length).toBe(
      before + 1,
    );
    await act(async () => {
      stuck({ findings: [insight('late')], rowsReturned: 1, unreadable: 0 });
    });
  });
});
