/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import InsightScoringPage from '@/app/projects/[id]/settings/insight-scoring/page';
import { insightScoringApi, type InsightScoringView } from '@/lib/insight-scoring-api';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push: mockPush }),
}));
let mockAdmin = true;
// Saving weights is the settings.manage permission (admin by default).
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: (perm: string) => perm !== 'settings.manage' || mockAdmin, resolved: true }),
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@/components/features/FeatureUpgrade', () => ({
  __esModule: true,
  default: ({ featureKey }: { featureKey: string }) => <div>upgrade:{featureKey}</div>,
}));
jest.mock('@/components/scoring/useScoringEngines', () => ({
  useScoringEngines: () => ({ current_version: 1, engines: [{ version: 1, severity: { max_weight: 3 } }] }),
  engineFor: (e: { engines: { version: number }[] } | undefined, v: number) => e?.engines.find((x) => x.version === v),
}));
let mockFeat = { enabled: true, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => mockFeat }));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/lib/insight-scoring-api', () => {
  const actual = jest.requireActual('@/lib/insight-scoring-api');
  return {
    ...actual,
    insightScoringApi: { get: jest.fn(), saveProject: jest.fn(), preview: jest.fn() },
  };
});

const m = insightScoringApi as jest.Mocked<typeof insightScoringApi>;

function view(overrides: Partial<InsightScoringView> = {}): InsightScoringView {
  return {
    categories: [
      { id: 'compliance', label: 'Compliance', pack_weight: 1, global: true },
      { id: 'billing', label: 'Billing', pack_weight: 1.5 },
      { id: 'security', global: true },
      { id: 'fraud' },
    ],
    project: { category_weights: { compliance: 3, billing: 0.5, fraud: 2 } },
    effective_weights: { compliance: 3, billing: 0.5, fraud: 2 },
    override_weights: { compliance: 3, billing: 0.5, fraud: 2 },
    ...overrides,
  };
}

const preview = {
  run: { run_id: 'r1', discovery_id: 'd1', discovery_date: '2026-11-19T09:00:00Z' },
  insights: 34,
  not_scored: 2,
  other_engine: 0,
  tiers_before: { critical: 5, investigate: 2, high: 11, low: 16 },
  tiers_after: { critical: 3, investigate: 2, high: 13, low: 16 },
  moved_up: [{ id: 'i9', name: 'Consent gap', analysis_area: 'consent', tier_before: 'low', tier_after: 'high', severity_before: 'low', severity_after: 'medium', weight_before: 1, weight_after: 2 }],
  moved_down: [
    { id: 'i1', name: 'Refund leak', analysis_area: 'billing', tier_before: 'critical', tier_after: 'high', severity_before: 'high', severity_after: 'medium', weight_before: 1.5, weight_after: 0.5 },
  ],
};

function renderPage() {
  return render(<MantineProvider><InsightScoringPage /></MantineProvider>);
}

const input = (id: string) => screen.getByTestId(`weight-input-${id}`) as HTMLInputElement;

beforeEach(() => {
  jest.clearAllMocks();
  mockAdmin = true;
  mockFeat = { enabled: true, loading: false };
  m.get.mockResolvedValue(view());
  m.preview.mockResolvedValue(preview);
});

describe('InsightScoringPage', () => {
  // The page moved out of the sidebar into Settings -> Advanced (#527 R4), so
  // it needs its own way back: there is no nav entry highlighting where the
  // reader is any more.
  it('offers a way back to the settings page it is reached from', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.click(screen.getByTestId('back-to-settings'));
    // With the #advanced fragment: the settings page honours the hash, and
    // without it Back lands on General, where the link that got you here is
    // not visible at all.
    expect(mockPush).toHaveBeenCalledWith('/projects/p1/settings#advanced');
  });

  it('shows the pack weight, this project\'s and what the next run uses, as the server resolved it', async () => {
    renderPage();
    const row = await screen.findByTestId('weight-row-billing');
    expect(within(row).getByText('Billing')).toBeInTheDocument();
    expect(within(row).getByText('×1.5')).toBeInTheDocument();
    // The project's ×3 is in the editable field and the next run's ×3 beside
    // it: one column states what is stored, the other what the engine resolved.
    expect(input('compliance').value).toBe('3');
    expect(screen.getByTestId('weight-effective-compliance')).toHaveTextContent('×3');
    // The deployment column is gone: a weight is a statement about a project.
    expect(screen.queryByText('Deployment default')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scope-switch')).not.toBeInTheDocument();
    expect(screen.getByTestId('weight-effective-billing')).toHaveTextContent('×0.5');
    // Unset is not ×1: the engine skips an unweighted category when it takes an
    // area's largest weight, so ×1 would misstate an area mapped beside a 0.5.
    expect(screen.getByTestId('weight-effective-security')).toHaveTextContent('Not weighted');
    expect(screen.getByText(/categories that have one; a category/)).toBeInTheDocument();
    // An id the pack does not declare is still a row, so its stored weight can be cleared.
    expect(within(screen.getByTestId('weight-row-fraud')).getByText("Not in this project's pack")).toBeInTheDocument();
    expect(input('fraud').value).toBe('2');
  });

  it('saves the project table whole: an edited weight, a cleared one, and the untouched ones', async () => {
    m.saveProject.mockResolvedValue(view({ project: { category_weights: { billing: 1.2 } } }));
    renderPage();
    await screen.findByTestId('weight-row-billing');
    expect(screen.getByTestId('save-weights')).toBeDisabled();

    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '1.2');
    await userEvent.click(screen.getByTestId('weight-clear-fraud'));
    await userEvent.click(screen.getByTestId('save-weights'));

    await waitFor(() => expect(m.saveProject).toHaveBeenCalledWith('p1', { compliance: 3, billing: 1.2 }));
  });

  it('clearing every project weight saves an empty table, not nothing', async () => {
    m.saveProject.mockResolvedValue(view({ project: { category_weights: {} } }));
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.click(screen.getByTestId('weight-clear-compliance'));
    await userEvent.click(screen.getByTestId('weight-clear-billing'));
    await userEvent.click(screen.getByTestId('weight-clear-fraud'));
    await userEvent.click(screen.getByTestId('save-weights'));
    await waitFor(() => expect(m.saveProject).toHaveBeenCalledWith('p1', {}));
  });

  it('saves this project and says so on the button', async () => {
    m.saveProject.mockResolvedValue(view({ project: { category_weights: { compliance: 2.5 } } }));
    renderPage();
    await screen.findByTestId('weight-row-compliance');

    expect(screen.getByTestId('save-weights')).toHaveTextContent('Save project weights');
    await userEvent.clear(input('compliance'));
    await userEvent.type(input('compliance'), '2.5');
    await userEvent.click(screen.getByTestId('save-weights'));

    await waitFor(() => expect(m.saveProject).toHaveBeenCalledWith('p1', { compliance: 2.5, billing: 0.5, fraud: 2 }));
    // The save answers with the resolved view, so there is no second read: a
    // re-read here would be a second source for "next run uses".
    expect(m.get).toHaveBeenCalledTimes(1);
  });

  it('refuses a weight the engine would not apply before asking the server', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '0');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('an emptied field or unfinished text left on blur never removes a stored weight', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    expect(screen.getByTestId('save-weights')).toBeDisabled();
    await userEvent.type(input('billing'), '-');
    await userEvent.tab();
    expect(screen.getByTestId('save-weights')).toBeDisabled();
    expect(m.saveProject).not.toHaveBeenCalled();
    // The clear button is the way to remove it.
    await userEvent.click(screen.getByTestId('weight-clear-billing'));
    expect(screen.getByTestId('save-weights')).toBeEnabled();
  });

  it('a pasted value in another notation is kept as pasted and invalid, not reformatted', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.click(input('billing'));
    await userEvent.paste('0.1e1');
    expect(input('billing').value).toBe('0.1e1');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('the stepper does not lift a stored weight below the usual floor up to it', async () => {
    m.get.mockResolvedValue(view({ project: { category_weights: { billing: 0.001 } } }));
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.click(input('billing'));
    await userEvent.keyboard('{ArrowDown}');
    expect(input('billing').value).not.toBe('0.01');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('emptying a field this scope stores nothing for returns the row to inheriting', async () => {
    renderPage();
    await screen.findByTestId('weight-row-security');
    await userEvent.type(input('security'), '2');
    expect(screen.getByTestId('save-weights')).toBeEnabled();
    await userEvent.clear(input('security'));
    expect(input('security').value).toBe('');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('a Discard after unfinished text shows the stored weight again', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '-');
    await userEvent.click(screen.getByTestId('discard-weights'));
    expect(input('billing').value).toBe('0.5');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('treats half-typed input as invalid, never as clearing the weight', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '-');
    expect(input('billing').value).toBe('-');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
    expect(m.saveProject).not.toHaveBeenCalled();
  });

  it('shows the error line under an invalid field in space every row already reserves', async () => {
    renderPage();
    await screen.findByTestId('weight-row-billing');
    // Reserved, not rendered on demand: present and hidden while valid.
    expect(screen.getByTestId('weight-error-billing')).toHaveStyle({ visibility: 'hidden' });
    expect(input('billing')).not.toHaveAttribute('aria-errormessage');

    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '5');
    expect(input('billing')).toHaveAttribute('aria-invalid', 'true');
    const err = screen.getByTestId('weight-error-billing');
    expect(err).toHaveStyle({ visibility: 'visible' });
    expect(err).toHaveTextContent('Above 0, at most 3');
    expect(input('billing')).toHaveAttribute('aria-errormessage', err.id);
    // Every other editable row keeps its own (hidden) line, so all rows stay one height.
    expect(screen.getByTestId('weight-error-security')).toHaveStyle({ visibility: 'hidden' });

    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '2');
    expect(screen.getByTestId('weight-error-billing')).toHaveStyle({ visibility: 'hidden' });
  });

  it('keeps the clear button space in every editable row, offered or not', async () => {
    renderPage();
    const row = await screen.findByTestId('weight-row-security');
    expect(screen.queryByTestId('weight-clear-security')).not.toBeInTheDocument();
    expect(row.querySelector('button[aria-hidden="true"]')).not.toBeNull();
  });

  it("shows the server's refusal when a save fails", async () => {
    m.saveProject.mockRejectedValue(new Error('category_weights["billing"]: weight 9 is outside (0, 3]'));
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '2');
    await userEvent.click(screen.getByTestId('save-weights'));
    expect(await screen.findByTestId('save-error')).toHaveTextContent('outside (0, 3]');
  });

  it('previews which way insights would move, with the changes one click away', async () => {
    renderPage();
    // One would move up (low -> high), one down out of the top tier, which is
    // named as the product names it: "Act now".
    const summary = await screen.findByTestId('preview-summary', {}, { timeout: 3000 });
    expect(summary).toHaveTextContent('1 would move down (1 out of Act now), 1 would move up');
    expect(screen.queryByTestId('preview-tally')).not.toBeInTheDocument();
    expect(screen.getByText(/Preview against your last run \(/)).toBeInTheDocument();

    // Collapsed until asked for.
    const toggle = screen.getByTestId('preview-toggle-changes');
    expect(toggle).toHaveTextContent('Show 2 changes');
    await userEvent.click(toggle);
    expect(toggle).toHaveTextContent('Hide changes');
    const up = screen.getByTestId('preview-moved-up');
    expect(up).toHaveTextContent('Would move up');
    expect(within(up).getByText('Consent gap')).toHaveAttribute('href', '/projects/p1/discoveries/d1/insights/i9');
    const down = screen.getByTestId('preview-moved-down');
    expect(down).toHaveTextContent('Would move down');
    expect(within(down).getByText('Refund leak')).toBeInTheDocument();
    expect(screen.getByTestId('preview-excluded')).toHaveTextContent('2 of 34 insights left out');
    expect(m.preview).toHaveBeenCalledWith('p1', { compliance: 3, billing: 0.5, fraud: 2 });
  });

  it('says how many would enter the top tier, and leaves out a part with nothing in it', async () => {
    m.preview.mockResolvedValue({
      ...preview,
      moved_up: [{ ...preview.moved_up[0], tier_before: 'high', tier_after: 'critical' }],
      moved_down: [],
    });
    renderPage();
    expect(await screen.findByTestId('preview-summary', {}, { timeout: 3000 }))
      .toHaveTextContent(/^0 would move down, 1 would move up \(1 into Act now\)$/);
  });

  it('shows a severity change that leaves the tier where it was', async () => {
    m.preview.mockResolvedValue({ ...preview, moved_up: [{ ...preview.moved_up[0], tier_before: 'low', tier_after: 'low', severity_before: 'low', severity_after: 'medium' }], moved_down: [] });
    renderPage();
    await userEvent.click(await screen.findByTestId('preview-toggle-changes', {}, { timeout: 3000 }));
    expect(screen.getByTestId('preview-toggle-changes')).toHaveTextContent('Hide changes');
    expect(screen.getByTestId('preview-moved-up')).toHaveTextContent('Low → Low · severity low → medium');
  });

  it('a failed save says so and leaves the table as it was', async () => {
    m.saveProject.mockRejectedValueOnce(new Error('db down'));
    renderPage();
    await screen.findByTestId('weight-row-compliance');
    await userEvent.clear(input('compliance'));
    await userEvent.type(input('compliance'), '2.5');
    await userEvent.click(screen.getByTestId('save-weights'));

    expect(await screen.findByTestId('save-error')).toHaveTextContent('db down');
    // The table is still there with the edit in it, so the save can be retried
    // rather than retyped.
    expect(screen.getByTestId('category-weight-table')).toBeInTheDocument();
    expect(input('compliance').value).toBe('2.5');
  });

  it('previews the edit, not the stored table', async () => {
    renderPage();
    await screen.findByTestId('preview-summary', {}, { timeout: 3000 });
    await userEvent.click(screen.getByTestId('weight-clear-fraud'));
    await waitFor(() => expect(m.preview).toHaveBeenLastCalledWith('p1', { compliance: 3, billing: 0.5 }), { timeout: 3000 });
  });

  it('a failed preview says so and leaves saving alone', async () => {
    m.preview.mockRejectedValue(new Error('failed to load the last discovery'));
    m.saveProject.mockResolvedValue(view());
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '2');
    expect(await screen.findByTestId('preview-error', {}, { timeout: 3000 })).toHaveTextContent('Saving is not affected');
    expect(screen.getByTestId('save-weights')).toBeEnabled();
  });

  it('a project with no run says there is nothing to preview against', async () => {
    m.preview.mockResolvedValue({ ...preview, run: null, insights: 0 });
    renderPage();
    expect(await screen.findByText(/No completed run yet/, {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('is read-only for a non-admin, who is not offered a preview the route would refuse', async () => {
    mockAdmin = false;
    renderPage();
    await screen.findByTestId('weight-row-billing');
    expect(input('billing')).toBeDisabled();
    expect(screen.queryByTestId('save-weights')).not.toBeInTheDocument();
    expect(screen.getByTestId('read-only-note')).toBeInTheDocument();
    await act(() => new Promise((r) => setTimeout(r, 600)));
    expect(m.preview).not.toHaveBeenCalled();
    expect(screen.queryByTestId('scoring-preview')).not.toBeInTheDocument();
  });

  it('does not crash on a category id that names an Object member', async () => {
    m.get.mockResolvedValue(view({
      categories: [{ id: 'constructor', label: 'Builder risk', pack_weight: 1 }],
      project: { category_weights: {} },
        effective_weights: { constructor: 1 },
    }));
    renderPage();
    expect(await screen.findByTestId('weight-row-constructor')).toHaveTextContent('Builder risk');
    expect(input('constructor').value).toBe('');
    expect(screen.getByTestId('save-weights')).toBeDisabled();
  });

  it('keeps a stored weight finer than the step when tabbing through it, and saves it as stored', async () => {
    m.get.mockResolvedValue(view({ project: { category_weights: { billing: 0.001, fraud: 2 } } }));
    m.saveProject.mockResolvedValue(view());
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.click(input('billing'));
    await userEvent.tab();
    expect(input('billing').value).toBe('0.001');
    await userEvent.click(screen.getByTestId('weight-clear-fraud'));
    await userEvent.click(screen.getByTestId('save-weights'));
    await waitFor(() => expect(m.saveProject).toHaveBeenCalledWith('p1', { billing: 0.001 }));
  });

  it('freezes the table while a save is in flight, so its answer cannot discard a newer edit', async () => {
    let finish: (v: InsightScoringView) => void = () => {};
    m.saveProject.mockReturnValue(new Promise((r) => { finish = r; }));
    renderPage();
    await screen.findByTestId('weight-row-billing');
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '2');
    await userEvent.click(screen.getByTestId('save-weights'));
    await waitFor(() => expect(input('fraud')).toBeDisabled());
    expect(screen.getByTestId('save-weights')).toHaveAttribute('data-loading', 'true');
    await act(async () => finish(view()));
    await waitFor(() => expect(input('fraud')).toBeEnabled());
  });

  it('hides a preview computed for an earlier table once the draft becomes invalid', async () => {
    renderPage();
    await screen.findByTestId('preview-summary', {}, { timeout: 3000 });
    await userEvent.clear(input('billing'));
    await userEvent.type(input('billing'), '0');
    expect(screen.queryByTestId('preview-summary')).not.toBeInTheDocument();
  });

  it('says so when no insight of the last run can be re-weighed', async () => {
    m.preview.mockResolvedValue({ ...preview, insights: 4, not_scored: 3, other_engine: 1, moved_up: [], moved_down: [] });
    renderPage();
    expect(await screen.findByTestId('preview-nothing-comparable', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/No insight would change/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('preview-toggle-changes')).not.toBeInTheDocument();
  });

  it('routes to the upgrade page when the feature is unavailable', () => {
    mockFeat = { enabled: false, loading: false };
    renderPage();
    expect(screen.getByText('upgrade:insight-scoring')).toBeInTheDocument();
    expect(m.get).not.toHaveBeenCalled();
  });
});

// The clear button's tooltip used to read "Clear — inherit from the layer
// below", written when there were three layers (the pack, a deployment
// default, the project). There are two now, so "below" named something the
// reader could neither see nor count -- it was asked about directly.
//
// Both branches are asserted, because they are different statements and a
// single one would be wrong on half the rows: `billing` has a pack weight to
// go back to, `fraud` has none and becomes "Not weighted" instead.
// `in_pack` is new. A dashboard rolled out ahead of the API sees responses
// without it, and reading membership from the flag alone labelled every
// weighted pack category "Not in this project's pack" beside its own pack
// weight for the length of the rollout.
describe('pack membership survives an API that does not send in_pack', () => {
  it('still treats a category with a pack weight as the pack\'s', async () => {
    m.get.mockResolvedValue(view({
      categories: [
        { id: 'billing', label: 'Billing', pack_weight: 1.5 },  // no in_pack
        // Declared by the pack with no usable weight: on an old API it has
        // neither in_pack nor pack_weight, and only its LABEL says the pack
        // carries it.
        { id: 'compliance', label: 'Compliance' },
        { id: 'fraud' },                                        // neither
      ],
    }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-row-billing')).toBeInTheDocument());

    expect(within(screen.getByTestId('weight-row-billing')).queryByText(/Not in this project/))
      .not.toBeInTheDocument();
    // A labelled row the pack declared but did not weight is still the pack's.
    expect(within(screen.getByTestId('weight-row-compliance')).queryByText(/Not in this project/))
      .not.toBeInTheDocument();
    // And the row that really is the project's alone still says so.
    expect(within(screen.getByTestId('weight-row-fraud')).getByText(/Not in this project/))
      .toBeInTheDocument();
  });

  it('uses the flag where the API does send it, for a declared but unweighted category', async () => {
    m.get.mockResolvedValue(view({
      categories: [{ id: 'billing', label: 'Billing', in_pack: true }],
    }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-row-billing')).toBeInTheDocument());

    // Declared by the pack, given no usable weight: in the pack all the same.
    expect(within(screen.getByTestId('weight-row-billing')).queryByText(/Not in this project/))
      .not.toBeInTheDocument();
  });
});

describe("the clear button says what clearing will leave behind", () => {
  // A tooltip is not announced on its own and Mantine shows one on hover only
  // by default, so the outcome also goes on the button's accessible name --
  // the one path a keyboard or screen-reader user actually has to it.
  // The outcome reaches assistive technology ONCE, and BEFORE focus.
  //
  // Two review rounds pulled this in opposite directions -- one that the
  // sentence was announced twice (it was in the aria-label and in the
  // tooltip's own `aria-describedby`), the next that relying on the tooltip
  // alone announces it too late, since Mantine adds that attribute only when
  // the tooltip opens. Neither flip would have settled it.
  //
  // So the description is ours and permanent: one visually-hidden element the
  // button always points at, with the tooltip kept as the visual affordance.
  // Asserted with the tooltip CLOSED, which is the case both findings were
  // actually about.
  it('describes the outcome before focus, once, and keeps the name the action', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-clear-billing')).toBeInTheDocument());

    const btn = screen.getByTestId('weight-clear-billing');
    // Never focused, never hovered: the tooltip has not opened.
    expect(btn).toHaveAccessibleDescription(/Clearing: go back to the pack's weight of ×1\.5/);
    expect(btn).toHaveAccessibleName('Clear the weight for Billing');
    expect(btn).not.toHaveAccessibleName(/pack's weight/);

    // And the row that loses its row says so, also without focus.
    expect(screen.getByTestId('weight-clear-fraud'))
      .toHaveAccessibleDescription(/not in the pack, so saving removes the row/);
  });

  it("names the pack's weight where there is one", async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-clear-billing')).toBeInTheDocument());

    await userEvent.hover(screen.getByTestId('weight-clear-billing'));
    expect(await screen.findByText(/go back to the pack's weight of ×1\.5/)).toBeInTheDocument();
    expect(screen.queryByText(/layer below/)).not.toBeInTheDocument();
  });

  it('says the category becomes Not weighted where the pack does not weight it', async () => {
    // `security` is a global id the pack carries no weight for. A project
    // weight gives it a clear button; clearing leaves the row in place and
    // unweighted, which is the middle of the three shapes.
    m.get.mockResolvedValue(view({
      project: { category_weights: { security: 2 } },
      override_weights: { security: 2 },
      effective_weights: { security: 2 },
    }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-clear-security')).toBeInTheDocument());

    await userEvent.hover(screen.getByTestId('weight-clear-security'));
    expect(await screen.findByText(/no weight for this category, so it becomes Not weighted/))
      .toBeInTheDocument();
  });

  it('says the row goes away where the category is the project\'s alone', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('weight-clear-fraud')).toBeInTheDocument());

    await userEvent.hover(screen.getByTestId('weight-clear-fraud'));
    // `fraud` is in neither the pack nor the globals, so the row exists only
    // because the project stores a weight for it -- clearing and saving takes
    // the row away rather than leaving it "Not weighted".
    expect(await screen.findByText(/not in the pack, so saving removes the row/))
      .toBeInTheDocument();
  });
});
