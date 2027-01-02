/**
 * @jest-environment jsdom
 */
// A change made by hand and a change approved in a conversation are both edits
// to the same Playbook, so one list shows both — and has to tell them apart,
// which is the whole reason the log records an origin.
//
// The rest of what matters here is the detail pane: it shows what a revision
// changed, derived from the log plus the live Playbook, and it offers an undo
// only where an undo is safe.
import '@testing-library/jest-dom';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PlaybookHistory from '@/components/projects/PlaybookHistory';

const getDomainPack = jest.fn();
const revertRevision = jest.fn();
jest.mock('@/lib/api', () => ({ api: { getDomainPack: (...a: unknown[]) => getDomainPack(...a) } }));
jest.mock('@/lib/packgen-api', () => ({ packGenApi: { revertRevision: (...a: unknown[]) => revertRevision(...a) } }));
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ resolved: true, can: (perm: string) => mockPerms.includes(perm) }),
}));
const notify = jest.fn();
jest.mock('@mantine/notifications', () => ({ notifications: { show: (...a: unknown[]) => notify(...a) } }));

// What the reader's role grants; undo needs playbook.edit.
let mockPerms: string[] = ['playbook.edit'];
// Undo is a pack-gen route; the log itself is readable without it.
let packGenEnabled = true;
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: () => ({ enabled: packGenEnabled, loading: false }),
}));

function wrap(ui: React.ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPerms = ['playbook.edit'];
  packGenEnabled = true;
  revertRevision.mockResolvedValue({ undid_revision: 6, new_revision: 7, restored_ids: ['aging'] });
});

const area = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, description: '', keywords: [], priority: 2, prompt: `${id} text`, ...over,
});

// One hand edit of `aging`, then a chat-approved add. Neither is blocked: they
// touch different areas.
function historyFixture() {
  return {
    slug: 'acme-retail',
    revision: 6,
    analysis_areas: {
      base: [area('aging', { name: 'Aging stock', prompt: 'the newer text {{QUERY_RESULTS}}', keywords: ['aging', 'stock'] })],
      categories: { buyers: [area('stock-cover', { name: 'Days of cover', prompt: 'cover text' })] },
    },
    revisions: [
      {
        revision: 5, origin: 'user', actor_sub: 'alice', summary: 'edited analysis areas: aging',
        area_ids: ['aging'], created_at: '2026-11-01T10:00:00Z',
        before: [area('aging', { name: 'Aging', prompt: 'the older text {{QUERY_RESULTS}}', keywords: ['aging'] })],
      },
      {
        revision: 6, origin: 'ask_session', actor_sub: 'bob', session_id: 's1', proposal_id: 'p1',
        summary: 'added analysis area "Days of cover"', area_ids: ['stock-cover'],
        created_at: '2026-11-02T10:00:00Z', before: [],
      },
    ],
  };
}

describe('PlaybookHistory — the list', () => {
  it('shows a hand edit and a chat change in one list, distinguishably, newest first', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);

    await waitFor(() => expect(screen.getByTestId('revision-6')).toBeInTheDocument());
    expect(getDomainPack).toHaveBeenCalledWith('acme-retail');
    expect(screen.getByText('revision 6')).toBeInTheDocument();
    expect(screen.getByTestId('revision-6')).toHaveTextContent('chat');
    expect(screen.getByTestId('revision-5')).toHaveTextContent('by hand');

    // Newest first: the last change is the one somebody came looking for.
    const list = screen.getByTestId('revision-6').parentElement as HTMLElement;
    const order = Array.from(list.children).map(c => c.getAttribute('data-testid'));
    expect(order).toEqual(['revision-6', 'revision-5']);
  });

  it('opens on the newest revision without a click', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByTestId('revision-detail-6')).toBeInTheDocument());
    expect(screen.queryByTestId('revision-detail-5')).not.toBeInTheDocument();
  });

  it('switches the detail pane to the revision picked', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    fireEvent.click(await screen.findByTestId('revision-5'));
    await waitFor(() => expect(screen.getByTestId('revision-detail-5')).toBeInTheDocument());
    expect(screen.queryByTestId('revision-detail-6')).not.toBeInTheDocument();
  });

  it('says so plainly when a Playbook has no history yet', async () => {
    getDomainPack.mockResolvedValue({ slug: 'acme-retail', revision: 1, revisions: [], analysis_areas: { base: [], categories: {} } });
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByText(/No changes recorded yet/i)).toBeInTheDocument());
  });

  it('explains an absent Playbook instead of asking for one', () => {
    wrap(<PlaybookHistory packSlug="" />);
    expect(screen.getByText(/no Playbook yet/i)).toBeInTheDocument();
    expect(getDomainPack).not.toHaveBeenCalled();
  });

  // Switching data source switches Playbook. A read for the previous one is
  // not an answer about this one: before the key, switching said "no changes
  // recorded yet" about a Playbook that has changes.
  it('does not answer for the previous data source\u2019s Playbook', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    const { rerender } = wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByTestId('revision-6')).toBeInTheDocument());

    // A read that never resolves: the new Playbook is still loading.
    getDomainPack.mockReturnValue(new Promise(() => {}));
    rerender(<MantineProvider><PlaybookHistory packSlug="acme-ops" /></MantineProvider>);

    expect(screen.getByText(/Loading the history/i)).toBeInTheDocument();
    expect(screen.queryByText(/No changes recorded yet/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('revision-6')).not.toBeInTheDocument();
  });

  // And a revision number picked from one Playbook's list must not select the
  // same number in another's.
  it('does not carry a selected revision across Playbooks', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    const { rerender } = wrap(<PlaybookHistory packSlug="acme-retail" />);
    fireEvent.click(await screen.findByTestId('revision-5'));
    await waitFor(() => expect(screen.getByTestId('revision-detail-5')).toBeInTheDocument());

    const other = historyFixture();
    other.slug = 'acme-ops';
    getDomainPack.mockResolvedValue(other);
    rerender(<MantineProvider><PlaybookHistory packSlug="acme-ops" /></MantineProvider>);

    // Its own newest, not the number that was selected in the other one.
    await waitFor(() => expect(screen.getByTestId('revision-detail-6')).toBeInTheDocument());
    expect(screen.queryByTestId('revision-detail-5')).not.toBeInTheDocument();
  });

  it('reports a failed read instead of an empty history', async () => {
    getDomainPack.mockRejectedValue(new Error('nope'));
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument());
  });
});

describe('PlaybookHistory — what a revision changed', () => {
  it('diffs the two sides of an edited area, and marks the result current', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    fireEvent.click(await screen.findByTestId('revision-5'));

    const change = await screen.findByTestId('area-change-aging');
    // Fields that moved are named; the prompt is a line diff.
    expect(change).toHaveTextContent('Aging');
    expect(change).toHaveTextContent('Aging stock');
    expect(change).toHaveTextContent('still current');
    const diff = screen.getByTestId('prompt-diff');
    expect(diff).toHaveTextContent('- the older text');
    expect(diff).toHaveTextContent('+ the newer text');
  });

  // An added area has no earlier version, so there is nothing to diff — the
  // pane shows what it became and says it was created.
  it('shows a created area as created, with its text', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    const change = await screen.findByTestId('area-change-stock-cover');
    expect(change).toHaveTextContent('area created');
    expect(screen.getByTestId('area-text-stock-cover')).toHaveTextContent('cover text');
    expect(screen.queryByTestId('prompt-diff')).not.toBeInTheDocument();
  });

  // One side is not a diff, but it is still a whole area: the prompt alone
  // does not say what priority it runs at or what it matches on.
  it('states every field of a created area, not just its prompt', async () => {
    const p = historyFixture();
    p.analysis_areas.categories = {
      buyers: [area('stock-cover', {
        name: 'Days of cover', prompt: 'cover text',
        description: 'how long current stock lasts', keywords: ['cover', 'stock'], priority: 1,
      })],
    };
    getDomainPack.mockResolvedValue(p);
    wrap(<PlaybookHistory packSlug="acme-retail" />);

    const change = await screen.findByTestId('area-change-stock-cover');
    expect(change).toHaveTextContent('how long current stock lasts');
    expect(change).toHaveTextContent('cover, stock');
    expect(change).toHaveTextContent('Priority');
  });

  it('shows an area a merge folded away as removed, with the text it had', async () => {
    const p = historyFixture();
    p.revision = 7;
    p.revisions.push({
      revision: 7, origin: 'ask_session', actor_sub: 'bob', session_id: 's2', proposal_id: 'p2',
      summary: 'merged two overlapping areas', area_ids: ['gone'], created_at: '2026-11-03T10:00:00Z',
      before: [area('gone', { name: 'Overlapping', prompt: 'folded away' })],
    });
    getDomainPack.mockResolvedValue(p);
    wrap(<PlaybookHistory packSlug="acme-retail" />);

    const change = await screen.findByTestId('area-change-gone');
    expect(change).toHaveTextContent('area removed');
    expect(screen.getByTestId('area-text-gone')).toHaveTextContent('folded away');
  });

  // A rewrite can move the description alone. Without a row for it the pane
  // would say the prompt did not change and show nothing else — a diff
  // reporting that nothing happened.
  it('shows a description-only change', async () => {
    getDomainPack.mockResolvedValue({
      slug: 'acme-retail', revision: 5,
      analysis_areas: { base: [area('aging', { description: 'now scoped to channel', prompt: 'same text' })], categories: {} },
      revisions: [{
        revision: 5, origin: 'ask_session', summary: 'narrowed an area', area_ids: ['aging'], created_at: '',
        before: [area('aging', { description: 'all stock', prompt: 'same text' })],
      }],
    });
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    const change = await screen.findByTestId('area-change-aging');
    expect(change).toHaveTextContent('Description');
    expect(change).toHaveTextContent('all stock');
    expect(change).toHaveTextContent('now scoped to channel');
  });

  it('says when the prompt itself did not move', async () => {
    getDomainPack.mockResolvedValue({
      slug: 'acme-retail', revision: 5,
      analysis_areas: { base: [area('aging', { name: 'Renamed', prompt: 'same text' })], categories: {} },
      revisions: [{
        revision: 5, origin: 'user', summary: 'renamed an area', area_ids: ['aging'], created_at: '',
        before: [area('aging', { name: 'Aging', prompt: 'same text' })],
      }],
    });
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByText(/prompt did not change/i)).toBeInTheDocument());
  });
});

describe('PlaybookHistory — undo', () => {
  it('undoes a change, says what it did, and re-reads the log', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" datasourceId="wh_ops" />);
    fireEvent.click(await screen.findByTestId('undo-6'));

    await waitFor(() => expect(revertRevision).toHaveBeenCalledWith('p1', { revision: 6, datasource_id: 'wh_ops' }));
    // The undo added an entry, so the log is stale until it is re-read.
    await waitFor(() => expect(getDomainPack).toHaveBeenCalledTimes(2));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ color: 'green' }));
  });

  // The log on screen describes a Playbook that has just moved on. Leaving it
  // up with a live button lets the same revision be undone twice, and the
  // second click earns a 409 for something that worked.
  it('goes back to loading until the re-read lands', async () => {
    getDomainPack.mockResolvedValueOnce(historyFixture());
    // The re-read after the undo never resolves, so the window stays open.
    getDomainPack.mockReturnValueOnce(new Promise(() => {}));
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);
    fireEvent.click(await screen.findByTestId('undo-6'));

    await waitFor(() => expect(screen.getByText(/Loading the history/i)).toBeInTheDocument());
    expect(screen.queryByTestId('undo-6')).not.toBeInTheDocument();
    expect(revertRevision).toHaveBeenCalledTimes(1);
  });

  // A refusal is usually a 409 — somebody else changed this Playbook — which
  // is precisely when what is on screen is out of date, so it re-reads too.
  it('reports a refused undo and re-reads the log', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    revertRevision.mockRejectedValue(new Error('the Playbook has moved on'));
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);
    fireEvent.click(await screen.findByTestId('undo-6'));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ color: 'red' })));
    await waitFor(() => expect(getDomainPack).toHaveBeenCalledTimes(2));
  });

  // "Puts it back as it was" is false for a created area: undoing that removes
  // it. A destructive click should not be described by the other case's words.
  it('says what the undo will actually do', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);
    expect(await screen.findByTestId('undo-note-6')).toHaveTextContent('Removes the area again');

    fireEvent.click(screen.getByTestId('revision-5'));
    await waitFor(() => expect(screen.getByTestId('undo-note-5')).toHaveTextContent('back as they were'));
  });

  // Out of order is refused by the server. The button is disabled and the
  // reason is on the page — as text, because a tooltip on a disabled button
  // never opens.
  it('blocks an undo a later revision overwrote, and says which to undo first', async () => {
    getDomainPack.mockResolvedValue({
      slug: 'acme-retail', revision: 7,
      analysis_areas: { base: [area('aging', { prompt: 'v3' })], categories: {} },
      revisions: [
        { revision: 5, origin: 'user', summary: 'first rewrite', area_ids: ['aging'], created_at: '', before: [area('aging', { prompt: 'v1' })] },
        { revision: 6, origin: 'user', summary: 'second rewrite', area_ids: ['aging'], created_at: '', before: [area('aging', { prompt: 'v2' })] },
      ],
    });
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);

    // The newest is undoable.
    await waitFor(() => expect(screen.getByTestId('undo-6')).toBeEnabled());

    fireEvent.click(screen.getByTestId('revision-5'));
    await waitFor(() => expect(screen.getByTestId('undo-blocked-5')).toBeDisabled());
    expect(screen.getByTestId('undo-note-5')).toHaveTextContent('Revision 6 also changed');
    expect(screen.queryByTestId('undo-5')).not.toBeInTheDocument();
  });

  // Undo changes the Playbook: a role without playbook.edit — a member, by
  // default — sees the history and cannot change it.
  it('offers no undo without playbook.edit', async () => {
    mockPerms = ['project.edit'];
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);
    await waitFor(() => expect(screen.getByTestId('revision-detail-6')).toBeInTheDocument());
    expect(screen.queryByTestId('undo-6')).not.toBeInTheDocument();
  });

  // An enterprise deployment can run with pack generation off. The revert
  // route goes with it, so the history stays readable and the button goes.
  it('offers no undo with pack generation off', async () => {
    packGenEnabled = false;
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" projectId="p1" />);
    await waitFor(() => expect(screen.getByTestId('revision-detail-6')).toBeInTheDocument());
    expect(screen.queryByTestId('undo-6')).not.toBeInTheDocument();
    // The log is still there — that is the point.
    expect(screen.getByTestId('revision-5')).toBeInTheDocument();
  });

  // And without a project to address the undo to, the history is read-only —
  // which is how it renders anywhere that only wants to show the log.
  it('offers no undo without a project', async () => {
    getDomainPack.mockResolvedValue(historyFixture());
    wrap(<PlaybookHistory packSlug="acme-retail" />);
    await waitFor(() => expect(screen.getByTestId('revision-detail-6')).toBeInTheDocument());
    expect(screen.queryByTestId('undo-6')).not.toBeInTheDocument();
    expect(screen.queryByTestId('undo-blocked-6')).not.toBeInTheDocument();
  });
});
