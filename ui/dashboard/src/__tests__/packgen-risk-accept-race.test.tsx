/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PackGenStatusPanel from '@/components/projects/PackGenStatusPanel';
import { api } from '@/lib/api';
import { packGenApi, PROJECT_STATE_PACK_GENERATION_DONE } from '@/lib/packgen-api';

// Accepting a pack snapshots the project's prompts FROM the pack as it is at
// that moment. So an accept that overtakes an in-flight risk save seeds the
// pre-edit weights, and the save then lands on a pack the project has already
// copied — the reviewer's numbers silently absent from the one place they
// matter, with both requests reporting success.
//
// A project snapshots its area configuration once and pack seeds are never
// re-applied, so there is no later moment at which those numbers arrive.

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/components/SchemaIndexPanel', () => ({
  SchemaIndexPanel: () => <div>SchemaIndexPanel</div>,
}));
jest.mock('@/lib/api', () => ({
  api: {
    getDomainPack: jest.fn(),
    // DraftDiffSummary compares the draft against the shipped packs, so the
    // panel does not render at all without it.
    listDomainPacks: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return {
    ...actual,
    packGenApi: {
      getProject: jest.fn(),
      setRiskConfig: jest.fn(),
      accept: jest.fn(),
      regenerateSection: jest.fn(),
      cancel: jest.fn(),
      generate: jest.fn(),
    },
  };
});

const draftPack = {
  id: 'pk1',
  slug: 'acme',
  name: 'Acme',
  description: 'A marketplace.',
  version: '0.1.0',
  author: 'Acme',
  source_url: '',
  is_published: false,
  categories: [{ id: 'buyers', name: 'Buyers', description: 'End consumers.' }],
  risk_taxonomy: [{ id: 'revenue_leak', label: 'Revenue leakage', weight: 2.5 }],
  prompts: { base: { base_context: 'c', exploration: 'e', recommendations: 'r' }, categories: {} },
  analysis_areas: {
    base: [{
      id: 'conversion', name: 'Conversion funnel', description: 'The funnel.',
      keywords: ['funnel'], priority: 1, risk_categories: ['revenue_leak'], prompt: 'p',
    }],
    categories: {},
  },
  profile_schema: { base: {}, categories: {} },
  created_at: '',
  updated_at: '',
};

const project = {
  id: 'p1',
  name: 'Acme',
  domain: 'acme',
  state: PROJECT_STATE_PACK_GENERATION_DONE,
  generate_pack: { enabled: true, pack_name: 'Acme', pack_slug: 'acme' },
};

// deferred lets a test hold a request open and decide when it resolves.
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function openPanel() {
  (api.getDomainPack as jest.Mock).mockResolvedValue(draftPack);
  render(
    <MantineProvider>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
    </MantineProvider>,
  );
  await screen.findByTestId('risk-config-save');
}

beforeEach(() => jest.clearAllMocks());

describe('accepting a pack while its risk settings are saving', () => {
  it('blocks acceptance until the save completes', async () => {
    const save = deferred<{ pack_slug: string; areas: number }>();
    (packGenApi.setRiskConfig as jest.Mock).mockReturnValue(save.promise);

    await openPanel();

    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('risk-config-save'));

    const accept = screen.getByRole('button', { name: 'Continue to discovery' });
    await waitFor(() => expect(accept).toBeDisabled());

    fireEvent.click(accept);
    expect(packGenApi.accept).not.toHaveBeenCalled();

    await act(async () => { save.resolve({ pack_slug: 'acme', areas: 1 }); });
    await waitFor(() => expect(accept).toBeEnabled());
  });

  it('leaves acceptance available when nothing is saving', async () => {
    await openPanel();
    expect(screen.getByRole('button', { name: 'Continue to discovery' })).toBeEnabled();
  });

  // The other half of the same race: an edit typed while the save is in
  // flight would be discarded by the reset that follows it, and reported as
  // saved although it was never submitted. The inputs are disabled instead,
  // which removes the case rather than managing it.
  it('freezes the risk inputs while the save is in flight', async () => {
    const save = deferred<{ pack_slug: string; areas: number }>();
    (packGenApi.setRiskConfig as jest.Mock).mockReturnValue(save.promise);

    await openPanel();
    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('risk-config-save'));

    await waitFor(() => expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled());
    expect(screen.getByTestId('risk-weight-revenue_leak')).toBeDisabled();

    await act(async () => { save.resolve({ pack_slug: 'acme', areas: 1 }); });
    await waitFor(() => expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled());
  });

  // A refused save keeps the reviewer's values and says why, rather than
  // clearing the edit and leaving them to retype a weight the server rejected.
  it('keeps the edit and shows the refusal when the save is rejected', async () => {
    (packGenApi.setRiskConfig as jest.Mock).mockRejectedValue(
      new Error('risk_taxonomy[0] ("revenue_leak"): weight 4 is outside (0, 3]'),
    );

    await openPanel();
    fireEvent.change(screen.getByTestId('risk-weight-revenue_leak'), { target: { value: '4' } });
    await act(async () => { fireEvent.click(screen.getByTestId('risk-config-save')); });

    await screen.findByTestId('risk-config-error');
    expect(screen.getByTestId('risk-config-error')).toHaveTextContent('outside (0, 3]');
    expect(screen.getByTestId('risk-weight-revenue_leak')).toHaveValue('4');
    expect(screen.queryByTestId('risk-config-saved')).not.toBeInTheDocument();
  });
});

// --- Round 2 review: the areas regeneration -----------------------------

describe('editing the risk settings while the areas are regenerating', () => {
  // The server now carries each area's risk configuration across a
  // regeneration by id, so a save made in that window is no longer lost. The
  // editor is still frozen, because a regeneration can rename or drop an
  // area — leaving the reviewer editing one that is about to stop existing.
  it('freezes the editor while the analysis areas are being regenerated', async () => {
    const regen = deferred<{ pack_slug: string; section: string; attempts: number }>();
    (packGenApi.regenerateSection as jest.Mock).mockReturnValue(regen.promise);

    await openPanel();

    // Ask for the areas section to be regenerated.
    const feedback = screen.getAllByPlaceholderText(/drop the churn area/i)[0];
    fireEvent.change(feedback, { target: { value: 'add weekly engagement' } });
    const regenerateButtons = screen.getAllByRole('button', { name: 'Regenerate' });
    fireEvent.click(regenerateButtons[2]);

    await waitFor(() => expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled());
    expect(screen.getByTestId('risk-weight-revenue_leak')).toBeDisabled();

    await act(async () => { regen.resolve({ pack_slug: 'acme', section: 'analysis_areas', attempts: 1 }); });
    await waitFor(() => expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled());
  });

  // Regenerating something else does not freeze it: only the areas section
  // rewrites the array the risk configuration lives on.
  // This used to assert the opposite — that only an AREAS regeneration froze
  // the editor, since a metadata rewrite cannot invalidate a mapping.
  //
  // Two review findings retired that distinction. Telling the sections apart
  // needs the pending one to be known, and the parents tracked a single
  // section id: starting a second regeneration overwrote it and the first to
  // finish cleared it, so the editor reopened while an areas rewrite was still
  // running. And every regeneration ends by re-reading the pack, so every one
  // of them makes the pack on screen stale when it lands, whatever section it
  // rewrote. A rule that holds for all of them has no hole to find.
  it('freezes the editor while any section regenerates', async () => {
    const regen = deferred<{ pack_slug: string; section: string; attempts: number }>();
    (packGenApi.regenerateSection as jest.Mock).mockReturnValue(regen.promise);

    await openPanel();

    const feedback = screen.getAllByPlaceholderText(/softer tone/i)[0];
    fireEvent.change(feedback, { target: { value: 'be warmer' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);

    await waitFor(() => expect(packGenApi.regenerateSection).toHaveBeenCalled());
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();

    await act(async () => { regen.resolve({ pack_slug: 'acme', section: 'metadata', attempts: 1 }); });
    await waitFor(() => {
      expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();
    });
  });
});
