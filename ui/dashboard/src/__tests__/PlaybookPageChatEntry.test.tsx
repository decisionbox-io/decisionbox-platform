/**
 * @jest-environment jsdom
 */
// The Playbook page's entry into the chat, and the one hazard that comes with
// moving the chat off this page: Save writes the WHOLE prompts document from
// in-memory state, so leaving with unsaved edits, approving a change in the
// chat and coming back to Save would overwrite the approved change with a
// stale copy.
import '@testing-library/jest-dom';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PromptsPage from '@/app/projects/[id]/prompts/page';

const push = jest.fn();
let search = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useRouter: () => ({ push }),
  useSearchParams: () => search,
}));

const getPrompts = jest.fn();
const getProject = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    getProject: (...a: unknown[]) => getProject(...a),
    getPrompts: (...a: unknown[]) => getPrompts(...a),
    updatePrompts: jest.fn(),
    // The page carries the per-area risk-category controls, and the scoring
    // components under them ask for the engine roster to label the calibration
    // a weight is read against. An empty roster is the path they already guard
    // for; without the method at all the whole page throws on mount and every
    // assertion below fails for a reason that has nothing to do with it.
    getScoringEngines: jest.fn().mockResolvedValue({ current_version: 1, engines: [] }),
  },
}));
const listWarehouses = jest.fn();
const getWarehousePrompts = jest.fn();
jest.mock('@/lib/warehouses-api', () => ({
  warehousesApi: {
    list: (...a: unknown[]) => listWarehouses(...a),
    getPrompts: (...a: unknown[]) => getWarehousePrompts(...a),
    updatePrompts: jest.fn(),
  },
  normId: (s: string) => s || 'default',
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@uiw/react-md-editor', () => ({
  __esModule: true,
  default: ({ value, onChange }: { value?: string; onChange?: (v: string) => void }) => (
    <textarea data-testid="md-editor" value={value || ''} onChange={e => onChange?.(e.target.value)} />
  ),
}));

// The button asks the COMPOSITE capability: editing by chat needs pack
// generation and agentic Ask, and with Ask off the request is answered as an
// ordinary insights question by the community handler.
let chatEditEnabled = true;
const featureAsked: string[] = [];
// Approving what the chat proposes needs playbook.edit, so the entry point does.
let mayEditPlaybook = true;
// The chat is an Ask conversation, so the entry also needs ask.query.
let mayAsk = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    resolved: true,
    can: (perm: string) => (perm !== 'playbook.edit' || mayEditPlaybook) && (perm !== 'ask.query' || mayAsk),
  }),
}));
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: (key: string) => {
    featureAsked.push(key);
    return { enabled: chatEditEnabled, loading: false };
  },
}));

function promptsDoc(areas: Record<string, unknown>) {
  return {
    base_context: 'bc', exploration: 'ex', recommendations: 'rec',
    analysis_areas: areas,
  };
}

const baseArea = (over: Record<string, unknown> = {}) => ({
  name: 'Aging stock', description: 'd', keywords: ['k'], prompt: 'p',
  is_base: true, is_custom: false, priority: 2, enabled: true, ...over,
});

function wrap() {
  return render(<MantineProvider><PromptsPage /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  search = new URLSearchParams();
  chatEditEnabled = true;
  mayEditPlaybook = true;
  featureAsked.length = 0;
  getProject.mockResolvedValue({ name: 'Acme', domain: 'acme-retail' });
  getPrompts.mockResolvedValue(promptsDoc({ aging: baseArea() }));
  getWarehousePrompts.mockResolvedValue(promptsDoc({ aging: baseArea() }));
  listWarehouses.mockResolvedValue({
    warehouses: [
      { id: 'default', label: 'Snowflake — Sales', domain: 'acme-retail' },
      { id: 'wh_ops', label: 'BigQuery — Ops', domain: 'acme-ops' },
    ],
    primary_warehouse_id: 'default',
  });
});

describe('Playbook page — edit by chat', () => {
  it('opens the Ask screen in playbook mode, carrying the selected data source', async () => {
    wrap();
    const button = await screen.findByTestId('edit-by-chat');
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(push).toHaveBeenCalledWith('/projects/p1/ask?surface=playbook&datasource=default');
  });

  it('asks the composite capability, not pack-gen alone', async () => {
    wrap();
    await screen.findByTestId('edit-by-chat');
    expect(featureAsked).toContain('playbook-chat');
    expect(featureAsked).not.toContain('pack-gen');
  });

  it('is absent when the Playbook editor is not available', async () => {
    chatEditEnabled = false;
    wrap();
    await screen.findByText('Playbook');
    expect(screen.queryByTestId('edit-by-chat')).not.toBeInTheDocument();
  });

  it('is absent for a role without playbook.edit', async () => {
    mayEditPlaybook = false;
    wrap();
    await screen.findByText('Playbook');
    expect(screen.queryByTestId('edit-by-chat')).not.toBeInTheDocument();
  });

  it('is absent for a role that may edit the playbook but not use Ask', async () => {
    mayAsk = false;
    wrap();
    await screen.findByText('Playbook');
    expect(screen.queryByTestId('edit-by-chat')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Save All/ })).toBeInTheDocument();
    mayAsk = true;
  });

  it('offers no saving to a role without playbook.edit, and says why', async () => {
    mayEditPlaybook = false;
    wrap();
    await screen.findByText('Playbook');
    expect(screen.queryByRole('button', { name: /Save All/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add Analysis Area/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('playbook-read-only')).toBeInTheDocument();
    // The editors are disabled too, so nothing changes that could not be saved.
    expect(screen.getByTestId('playbook-editor')).toBeDisabled();
  });

  it('offers saving to a role with playbook.edit', async () => {
    wrap();
    await screen.findByText('Playbook');
    expect(screen.getByRole('button', { name: /Save All/ })).toBeInTheDocument();
    expect(screen.queryByTestId('playbook-read-only')).not.toBeInTheDocument();
    expect(screen.getByTestId('playbook-editor')).toBeEnabled();
  });

  it('refuses while the form has unsaved edits, and can still say why', async () => {
    wrap();
    await screen.findByTestId('edit-by-chat');

    // Edit a prompt. The page keeps the whole document in memory and Save
    // writes all of it, which is what makes leaving now unsafe.
    const editor = screen.getAllByTestId('md-editor')[0];
    fireEvent.change(editor, { target: { value: 'edited base context' } });

    // data-disabled rather than disabled, so the tooltip explaining the
    // refusal can open at all — a disabled button never shows one. The click
    // has to be refused by the handler instead, so that is what is asserted.
    const button = await waitFor(() => {
      const b = screen.getByTestId('edit-by-chat');
      expect(b).toHaveAttribute('data-disabled');
      return b;
    });
    fireEvent.click(button);
    expect(push).not.toHaveBeenCalled();
  });
});

// The right-hand detail pane must be able to scroll, and the prompt editor
// must keep a usable height.
//
// Measured in a real browser at 1440x700 before the fix: with `min-height: 0`
// the editor collapsed to 146px to fit, so the card's content exactly matched
// its box — nothing overflowed, nothing scrolled, and the editor was a sliver.
// A floor is what creates the overflow; the overflow rule is what lets you
// reach it.
describe('Playbook page — the detail pane scrolls', () => {
  it('gives the detail card its own scroll and the editor a floor', async () => {
    wrap();
    fireEvent.click(await screen.findByText('Aging stock'));
    await waitFor(() => expect(screen.getByText('Area Name')).toBeInTheDocument());

    const card = screen.getByText('Area Name').closest('.mantine-Card-root') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.style.overflowY).toBe('auto');

    const editorWrapper = screen.getAllByTestId('md-editor')[0].parentElement as HTMLElement;
    const floor = parseInt(editorWrapper.style.minHeight || '0', 10);
    expect(floor).toBeGreaterThan(200);
  });

});

// The change history is a page of its own, linked from here and nowhere else.
// It is a technical record, so the link is quiet — and it carries the data
// source being looked at, because each one has its own Playbook and its own
// history.
describe('Playbook page — the change-history link', () => {
  it('routes to the history page for the selected data source', async () => {
    wrap();
    fireEvent.click(await screen.findByTestId('change-history-link'));
    expect(push).toHaveBeenCalledWith('/projects/p1/prompts/history?datasource=default');
  });

  // The other half of carrying it: the history page hands the data source
  // back, and opening on a different one than the user just reviewed is how
  // somebody edits the wrong Playbook.
  it('opens on the data source a link asked for', async () => {
    search = new URLSearchParams('datasource=wh_ops');
    wrap();
    await screen.findByTestId('change-history-link');
    expect(getWarehousePrompts).toHaveBeenCalledWith('p1', 'wh_ops');
    expect(push).not.toHaveBeenCalled();
  });

  it('ignores a data source this project does not have', async () => {
    search = new URLSearchParams('datasource=wh_from_another_project');
    wrap();
    await screen.findByTestId('change-history-link');
    expect(getPrompts).toHaveBeenCalledWith('p1');
    expect(getWarehousePrompts).not.toHaveBeenCalled();
  });

  // Leaving loses unsaved edits — the page re-reads them on the way back —
  // so while the form is dirty the link is text, not a link, and the tooltip
  // still answers why. Text, because a tooltip on a disabled control never
  // opens.
  it('stops being a link while the form has unsaved edits', async () => {
    wrap();
    await screen.findByTestId('change-history-link');
    fireEvent.change(screen.getAllByTestId('md-editor')[0], { target: { value: 'edited' } });

    await waitFor(() => expect(screen.getByTestId('change-history-blocked')).toBeInTheDocument());
    expect(screen.queryByTestId('change-history-link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('change-history-blocked'));
    expect(push).not.toHaveBeenCalled();
  });

  // Not in the sidebar's list, not a panel, and not taking height from the
  // editor: this page is a fixed-height master–detail.
  it('keeps the history off this page', async () => {
    wrap();
    await screen.findByTestId('change-history-link');
    expect(screen.queryByTestId('playbook-history')).not.toBeInTheDocument();
    expect(screen.queryByTestId('revision-detail-6')).not.toBeInTheDocument();
  });
});

// Save writes the WHOLE prompts document to whatever data source is selected,
// so the form and the selector have to agree. A switch that failed must not
// leave them disagreeing: one Playbook's areas written onto another's is a
// single click away.
describe('Playbook page — a data-source switch that fails', () => {
  it('puts the selector back rather than leaving the old prompts under the new one', async () => {
    getWarehousePrompts.mockRejectedValue(new Error('warehouse unreachable'));
    wrap();
    await screen.findByTestId('edit-by-chat');

    fireEvent.click(screen.getByTestId('prompts-datasource-select'));
    fireEvent.click(await screen.findByText('BigQuery — Ops'));

    // The chat button carries the selected data source, which is how the
    // selection is observable without reaching into state.
    await waitFor(() => expect(getWarehousePrompts).toHaveBeenCalled());
    await waitFor(() => {
      fireEvent.click(screen.getByTestId('edit-by-chat'));
      expect(push).toHaveBeenLastCalledWith('/projects/p1/ask?surface=playbook&datasource=default');
    });
  });
});

describe('Playbook page — removing an area', () => {
  // An approved chat change marks the area it touched is_custom, which is what
  // the badge has always meant. Removing one from the project's prompts is a
  // different thing, and only ever applied to areas the user created.
  it('offers no bin for a customised BASE area', async () => {
    getPrompts.mockResolvedValue(promptsDoc({ aging: baseArea({ is_custom: true }) }));
    wrap();
    fireEvent.click(await screen.findByText('Aging stock'));
    await waitFor(() => expect(screen.getByText('Area Name')).toBeInTheDocument());
    expect(screen.queryByTestId('remove-area')).not.toBeInTheDocument();
  });

  it('offers the bin for an area the user created', async () => {
    getPrompts.mockResolvedValue(promptsDoc({
      'hand-written': baseArea({ name: 'Hand written', is_base: false, is_custom: true }),
    }));
    wrap();
    fireEvent.click(await screen.findByText('Hand written'));
    await waitFor(() => expect(screen.getByText('Area Name')).toBeInTheDocument());
    expect(screen.getByTestId('remove-area')).toBeInTheDocument();
  });
});
