/**
 * @jest-environment jsdom
 */

/**
 * A link that names a project, and the reader who moves on (#519).
 *
 * `?p=` says where a question or a search belongs. Two things have to be
 * true about it, and neither was:
 *
 *  - the search runs in THAT project and nowhere else. The project is opened
 *    with a state change, so a screen that searched on sight posted the
 *    reader's words — and a history row — to whichever project happened to
 *    be open first.
 *  - it stops being an instruction once the reader moves. Submitting a
 *    search puts the current project in the address; picking another one
 *    from the sidebar then read `p` as "go back", and did.
 */

import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { InsightSearch } from '@/components/business/findings/InsightSearch';
import ProjectSwitcher from '@/components/business/ProjectSwitcher';
import { addressAfterSwitch } from '@/lib/business/routes';
import {
  announceAddress,
  changeProject,
  forgetSpentLinkParams,
  linkParamsSpent,
  spendLinkParams,
} from '@/lib/business/link-scope';

const A = '6a8f4e5c3ac07d0f268a2bc1';
const B = '6b8f4e5c3ac07d0f268a2bc2';

let mockQuery = new URLSearchParams();
const replace = jest.fn();
jest.mock('next/navigation', () => ({
  useSearchParams: () => mockQuery,
  usePathname: () => '/b/insights',
  useRouter: () => ({ push: jest.fn(), replace }),
}));

const searchInsights = jest.fn();
const listSearchHistory = jest.fn();
const getPrompts = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    searchInsights: (...args: unknown[]) => searchInsights(...args),
    listSearchHistory: (...args: unknown[]) => listSearchHistory(...args),
    getPrompts: (...args: unknown[]) => getPrompts(...args),
  },
  enabledAnalysisAreas: () => [],
}));

let mockProjectId: string | null = A;
const selectProject = jest.fn();
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({
    projectId: mockProjectId,
    project: mockProjectId ? { id: mockProjectId, name: 'Acme Retail' } : null,
    projects: [
      { id: A, name: 'Acme Retail' },
      { id: B, name: 'Beta Foods' },
    ],
    projectsLoading: false,
    me: { sub: 'alice' },
    signedIn: true,
    identityResolved: true,
    selectProject,
    insights: { findings: [] },
    recommendations: { findings: [] },
  }),
}));
jest.mock('@/lib/readState', () => ({ useReadSet: () => new Set<string>() }));

beforeEach(() => {
  mockQuery = new URLSearchParams();
  window.history.replaceState({}, '', '/b/insights');
  mockProjectId = A;
  replace.mockReset();
  selectProject.mockReset();
  forgetSpentLinkParams();
  searchInsights.mockReset();
  searchInsights.mockResolvedValue({ results: [] });
  listSearchHistory.mockReset();
  listSearchHistory.mockResolvedValue([]);
  getPrompts.mockReset();
  getPrompts.mockResolvedValue({});
});

// Search lives inside the Insights page (#579): the box and its results,
// with the list as what shows when there is no search.
function SearchOnInsights() {
  return <InsightSearch projectId={mockProjectId ?? ''}>{null}</InsightSearch>;
}

function renderSearch() {
  return render(
    <MantineProvider>
      <SearchOnInsights />
    </MantineProvider>,
  );
}

describe('a search link that names a project', () => {
  it('opens that project, and does not search the one already open', async () => {
    mockQuery = new URLSearchParams(`q=churn&p=${B}`);
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${B}`);
    renderSearch();
    await waitFor(() => expect(selectProject).toHaveBeenCalledWith(B));
    // The whole point: nothing was sent anywhere while the project was on
    // its way, because the query would have been recorded in project A's
    // search history — a reader's words in a project their link never named.
    expect(searchInsights).not.toHaveBeenCalled();
  });

  it('searches once the project it named is the one open', async () => {
    mockQuery = new URLSearchParams(`q=churn&p=${B}`);
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${B}`);
    mockProjectId = B;
    renderSearch();
    await waitFor(() => expect(searchInsights).toHaveBeenCalledTimes(1));
    expect(searchInsights).toHaveBeenCalledWith(B, expect.objectContaining({ query: 'churn' }));
    expect(selectProject).not.toHaveBeenCalled();
  });

  it('ignores a project id that is not one', async () => {
    // Otherwise a malformed link holds the search for a project that is
    // never going to open, and the screen just sits there.
    mockQuery = new URLSearchParams('q=churn&p=not-an-id');
    window.history.replaceState({}, '', '/b/insights?q=churn&p=not-an-id');
    renderSearch();
    await waitFor(() => expect(searchInsights).toHaveBeenCalledWith(A, expect.anything()));
    expect(selectProject).not.toHaveBeenCalled();
  });
});

describe('the spent-link fact itself', () => {
  // Every screen AND the provider consult this in the same render, so
  // its answer has to be the same for all of them — and has to stop
  // being true once the address has actually moved on.
  it('answers the same however many times it is asked', () => {
    spendLinkParams(`?q=churn&p=${A}`);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(true);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(true);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(true);
  });

  it('forgets as soon as a different address is asked about', () => {
    // Otherwise a link the reader opens later, carrying the same words,
    // would be ignored for no reason they could see.
    spendLinkParams(`?q=churn&p=${A}`);
    expect(linkParamsSpent('q=something%20else')).toBe(false);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
  });

  it('spends nothing until a switch happens', () => {
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
    announceAddress(`?q=churn&p=${A}`);
    // Announcing is not spending: the reader is going there.
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
  });
});

describe('asking the same thing again', () => {
  it('runs the search a second time', async () => {
    // Neither the text nor the address changes, so nothing told the
    // screen to ask again — and it sat on results that may be a
    // discovery run out of date.
    mockQuery = new URLSearchParams();
    window.history.replaceState({}, '', '/b/insights');
    renderSearch();
    const box = await screen.findByTestId('b-search-input');
    await userEvent.type(box, 'churn{Enter}');
    await waitFor(() => expect(searchInsights).toHaveBeenCalledTimes(1));
    await userEvent.type(box, '{Enter}');
    await waitFor(() => expect(searchInsights).toHaveBeenCalledTimes(2));
  });
});

describe('an announced address that has arrived', () => {
  it('is no longer on its way, so a later switch cannot spend it', () => {
    // Run a search, go Home, switch project, press Back: the switch was
    // spending a search the reader had already run, so Back restored its
    // address over an empty screen.
    announceAddress(`?q=churn&p=${A}`);
    // The navigation commits — which is a screen asking about that very
    // address.
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
    // Somewhere else entirely, and only then a switch.
    window.history.replaceState({}, '', '/b');
    changeProject(B, A, selectProject, replace);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
  });
});

describe('a question restored by Back', () => {
  it('still belongs to the project the address names', async () => {
    // Open a search for A, clear it, switch to B, press Back. The question
    // comes back by navigation — and so does `p`, or those words are run
    // against B and recorded in B's history.
    mockQuery = new URLSearchParams();
    window.history.replaceState({}, '', '/b/insights');
    mockProjectId = B;
    const { rerender } = renderSearch();
    await screen.findByTestId('b-search-input');
    expect(searchInsights).not.toHaveBeenCalled();

    // Back: the address names A again, and so does React's copy.
    mockQuery = new URLSearchParams(`q=churn&p=${A}`);
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${A}`);
    rerender(
      <MantineProvider>
        <SearchOnInsights />
      </MantineProvider>,
    );
    await waitFor(() => expect(selectProject).toHaveBeenCalledWith(A));
    expect(searchInsights).not.toHaveBeenCalled();
  });
});

describe('the reader picking another project', () => {
  it('leaves the question and the link behind', () => {
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${A}`);
    expect(addressAfterSwitch(B)).toBe('/b/insights');
  });

  it('keeps everything else in the address', () => {
    window.history.replaceState({}, '', `/b/insights?severity=high&p=${A}`);
    expect(addressAfterSwitch(B)).toBe('/b/insights?severity=high');
  });

  it('opens the same Settings page for the project picked', () => {
    // The project is in the path there, and the query was about the last one.
    window.history.replaceState({}, '', `/b/settings/projects/${A}/data-sources?edit=wh1`);
    expect(addressAfterSwitch(B)).toBe(`/b/settings/projects/${B}/data-sources`);
    window.history.replaceState({}, '', `/b/settings/projects/${A}/settings/web-tools`);
    expect(addressAfterSwitch(B)).toBe(`/b/settings/projects/${B}/settings/web-tools`);
    // The playbook's chat is about one of the last project's data sources.
    window.history.replaceState({}, '', `/b/settings/projects/${A}/ask?surface=playbook&datasource=d1`);
    expect(addressAfterSwitch(B)).toBe(`/b/settings/projects/${B}/prompts`);
    window.history.replaceState({}, '', `/b/settings/projects/${A}/audit`);
    expect(addressAfterSwitch(A)).toBeNull();
  });

  it('changes nothing when the link named the project being opened', () => {
    // Arriving on a colleague's link: the switch IS the link being honoured,
    // so the question is for this project, and `p` is what a copy of this
    // address still needs.
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${B}`);
    expect(addressAfterSwitch(B)).toBeNull();
  });

  it('drops a question that named no project at all', () => {
    // A mapped full-view link used to arrive without `p`, and a switch
    // then re-submitted those words — and recorded them — in the project
    // the reader had just opened.
    window.history.replaceState({}, '', '/b/insights?q=churn');
    expect(addressAfterSwitch(B)).toBe('/b/insights');
  });

  it("drops a bot's learning-session filter, which belongs to the project left", () => {
    // A Team Bot's "See all" opens Insights for one learning session; that
    // session's id means nothing in the project just opened.
    window.history.replaceState({}, '', '/b/insights?run=d-123&area=stock');
    expect(addressAfterSwitch(B)).toBe('/b/insights?area=stock');
  });

  it('leaves a finding behind too', () => {
    // "Ask about this" in project A, then a switch to B before sending:
    // the composer still said it was asking about A's finding, and the
    // server drops a seed it cannot resolve in B — an answer presented as
    // grounded in a finding it never saw.
    window.history.replaceState({}, '', '/b/threads/new?seed_type=insight&seed_id=ins-7');
    expect(addressAfterSwitch(B)).toBe('/b/threads/new');
  });

  it('keeps the finding when the address names the project being opened', () => {
    window.history.replaceState(
      {},
      '',
      `/b/threads/new?seed_type=insight&seed_id=ins-7&p=${B}`,
    );
    expect(addressAfterSwitch(B)).toBeNull();
  });

  it('leaves a conversation behind, because it belongs to one project', () => {
    // Its address in another project is a session that project has never
    // heard of: the chat remounts and is told it does not exist.
    window.history.replaceState({}, '', `/b/threads/thr-7?p=${A}`);
    expect(addressAfterSwitch(B)).toBe('/b/threads');
    // Even with nothing else in the address.
    window.history.replaceState({}, '', '/b/threads/thr-7');
    expect(addressAfterSwitch(B)).toBe('/b/threads');
  });

  it('leaves a finding, a list and a summary behind too', () => {
    // Each names one thing inside one project: its id means nothing in
    // the next one, so the screen asks and is told it does not exist.
    for (const [from, to] of [
      ['/b/insights/ins-7', '/b/insights'],
      ['/b/recommendations/rec-2', '/b/recommendations'],
      ['/b/lists/l1', '/b/lists'],
      ['/b/summaries/run-9', '/b/summaries'],
    ]) {
      window.history.replaceState({}, '', from);
      expect(addressAfterSwitch(B)).toBe(to);
    }
  });

  it('keeps a screen that asks the same question of any project', () => {
    for (const path of ['/b', '/b/insights', '/b/lists', '/b/insights', '/b/settings']) {
      window.history.replaceState({}, '', path);
      expect(addressAfterSwitch(B)).toBeNull();
    }
  });

  it('stays on a blank chat, which belongs to nobody yet', () => {
    window.history.replaceState({}, '', '/b/threads/new');
    expect(addressAfterSwitch(B)).toBeNull();
  });

  it('changes nothing when there is nothing to leave behind', () => {
    window.history.replaceState({}, '', '/b/insights?severity=high');
    expect(addressAfterSwitch(B)).toBeNull();
  });

  it('spends nothing when the project picked is the one already open', async () => {
    // Closing the picker over a search wiped the results while the
    // address still held the query: `selectProject` does nothing for the
    // active project, but the gesture had already spent its parameters.
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${A}`);
    changeProject(A, A, selectProject, replace);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(false);
    expect(selectProject).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('spends an address a screen is still navigating to', () => {
    // Submit a search, switch project before the router commits: the
    // switcher was looking at an address that did not hold the question
    // yet, so nothing was spent and the navigation landed in the new
    // project still carrying the old one's `p`.
    window.history.replaceState({}, '', '/b/insights');
    announceAddress(`?q=churn&p=${A}`);
    changeProject(B, A, selectProject, replace);
    expect(linkParamsSpent(`q=churn&p=${A}`)).toBe(true);
  });

  it('spends the link when a chooser replaces an unopenable project', () => {
    // The home's chooser appears BECAUSE the address names a project this
    // reader cannot open. Picking an accessible one has to spend that
    // link, or the provider reselects the dead one on the next render.
    window.history.replaceState({}, '', `/b?p=${A}`);
    changeProject(B, null, selectProject, replace);
    expect(linkParamsSpent(`p=${A}`)).toBe(true);
    expect(selectProject).toHaveBeenCalledWith(B);
    expect(replace).toHaveBeenCalledWith('/b');
  });

  it('rewrites the address before the switch', async () => {
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${A}`);
    render(
      <MantineProvider>
        <ProjectSwitcher />
      </MantineProvider>,
    );
    await userEvent.click(screen.getByTestId('b-project-card'));
    await userEvent.click(screen.getByTestId(`b-project-option-${B}`));
    expect(replace).toHaveBeenCalledWith('/b/insights');
    expect(selectProject).toHaveBeenCalledWith(B);
  });
});

describe('the switch and the render that follows it', () => {
  it('neither reopens nor re-asks what the reader has left behind', async () => {
    // The bounce, as it actually happened on the stack: the switcher
    // opens the project the reader picked, and the shell remounts this
    // screen on it in the same commit — before either copy of the
    // address has caught up. Acting on React's copy wrote the cookie
    // straight back to the project they had just left and posted their
    // old question to the new one; acting on `window.location` broke the
    // other direction, a navigation. So the switcher says so out loud.
    mockQuery = new URLSearchParams(`q=churn&p=${A}`);
    window.history.replaceState({}, '', `/b/insights?q=churn&p=${A}`);
    spendLinkParams(`?q=churn&p=${A}`);
    mockProjectId = B;
    renderSearch();
    await screen.findByTestId('b-search-input');
    await act(async () => {});
    expect(selectProject).not.toHaveBeenCalled();
    expect(searchInsights).not.toHaveBeenCalled();
  });

  it('runs a search the reader navigated to, even from a spent address', async () => {
    // React's copy moves first on a navigation, and this is the case
    // reading `window.location` instead got wrong: the query went to the
    // project that was open before the link was followed.
    spendLinkParams('?q=something%20else');
    mockQuery = new URLSearchParams(`q=churn&p=${B}`);
    window.history.replaceState({}, '', '/b/insights');
    mockProjectId = B;
    renderSearch();
    await waitFor(() => expect(searchInsights).toHaveBeenCalledWith(B, expect.objectContaining({
      query: 'churn',
    })));
  });
});
