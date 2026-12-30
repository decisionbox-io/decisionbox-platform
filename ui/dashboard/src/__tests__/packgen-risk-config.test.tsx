/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import React, { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import PackRiskConfig from '@/components/projects/PackRiskConfig';
import type { DomainPack } from '@/lib/api';
import type { PackRiskConfigEdit } from '@/lib/packgen-api';

// The generated pack's risk configuration, in draft review.
//
// This is the first and only moment a customer sees these numbers: a project
// snapshots its area configuration at creation and pack seeds are never
// re-applied, so the weights a pack is accepted with are the weights that
// project runs on. So what matters here is that the generated values are
// VISIBLE, that an edit reaches the parent in the shape the API expects, and
// that clearing an override produces "no override" rather than a zero.

const pack = (over: Partial<DomainPack> = {}): DomainPack => ({
  id: 'p1',
  slug: 'acme',
  name: 'Acme',
  description: 'A marketplace.',
  version: '0.1.0',
  author: 'Acme',
  source_url: '',
  is_published: false,
  categories: [{ id: 'buyers', name: 'Buyers', description: 'End consumers.' }],
  risk_taxonomy: [
    { id: 'revenue_leak', label: 'Revenue leakage', description: 'Orders lost.', weight: 2.5 },
    { id: 'customer_churn', label: 'Customer churn', description: 'Buyers who stop.', weight: 2 },
  ],
  prompts: { base: { base_context: '', exploration: '', recommendations: '' }, categories: {} },
  analysis_areas: {
    base: [{
      id: 'conversion', name: 'Conversion funnel', description: 'The funnel.',
      keywords: ['funnel'], priority: 1, risk_categories: ['revenue_leak'], prompt: '',
    }],
    categories: {
      buyers: [{
        id: 'repeat', name: 'Repeat purchase', description: 'Buying again.',
        keywords: ['repeat'], priority: 2, risk_categories: ['customer_churn'],
        severity_weight: 1.5, prompt: '',
      }],
    },
  },
  profile_schema: { base: {}, categories: {} },
  created_at: '',
  updated_at: '',
  ...over,
});

// oneArea is the same pack with a single analysis area. Used wherever a test
// opens a category dropdown: every selector offers the same ids, so with two
// areas on screen an option's text matches twice.
const oneArea = (): DomainPack => ({
  ...pack(),
  analysis_areas: { base: pack().analysis_areas.base, categories: {} },
});

// Harness owns the edit state the way the two real parents do — the component
// is deliberately state-free so the onboarding panel and the per-datasource
// modal share one copy of it.
function Harness({
  value = pack(),
  onSave = jest.fn(),
  onEdit,
}: {
  value?: DomainPack;
  onSave?: () => void;
  onEdit?: (next: PackRiskConfigEdit) => void;
}) {
  const [edit, setEdit] = useState<PackRiskConfigEdit>({});
  return (
    <MantineProvider>
      <PackRiskConfig
        pack={value}
        edit={edit}
        onChange={(next) => { setEdit(next); onEdit?.(next); }}
        onSave={onSave}
        saving={false}
      />
    </MantineProvider>
  );
}

describe('PackRiskConfig', () => {
  it('shows the generated taxonomy with its weights', () => {
    render(<Harness />);
    expect(screen.getByText('Revenue leakage')).toBeInTheDocument();
    expect(screen.getByText('Orders lost.')).toBeInTheDocument();
    expect(screen.getByTestId('risk-weight-revenue_leak')).toHaveValue('2.5');
    expect(screen.getByTestId('risk-weight-customer_churn')).toHaveValue('2');
  });

  // Every area, base and per-category: an area whose mapping the reviewer
  // cannot see is one they cannot fix, and a per-category area is exactly the
  // one a flat list would drop.
  it('shows every area with its generated mapping', () => {
    render(<Harness />);
    expect(screen.getByText('Conversion funnel')).toBeInTheDocument();
    expect(screen.getByText('base area')).toBeInTheDocument();
    expect(screen.getByText('Repeat purchase')).toBeInTheDocument();
    expect(screen.getByText('category: buyers')).toBeInTheDocument();
    // The override the generator produced, so a reviewer can see it before
    // deciding whether to keep it.
    expect(screen.getByTestId('risk-area-weight-repeat')).toHaveValue('1.5');
    expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('');
  });

  it('raises a changed weight to the parent', async () => {
    const onEdit = jest.fn();
    render(<Harness onEdit={onEdit} />);

    const weight = screen.getByTestId('risk-weight-revenue_leak');
    await userEvent.clear(weight);
    await userEvent.type(weight, '1.5');

    await waitFor(() => expect(onEdit).toHaveBeenCalled());
    const last = onEdit.mock.calls[onEdit.mock.calls.length - 1][0] as PackRiskConfigEdit;
    // The whole taxonomy, because removing or reordering a category is a
    // legitimate edit that a patch shape could not express.
    expect(last.risk_taxonomy).toHaveLength(2);
    expect(last.risk_taxonomy?.[0]).toMatchObject({ id: 'revenue_leak', weight: 1.5 });
    expect(last.risk_taxonomy?.[1]).toMatchObject({ id: 'customer_churn', weight: 2 });
  });

  it('raises a changed area mapping keyed by area id', async () => {
    const onEdit = jest.fn();
    // One area, so the option clicked below is unambiguous: every selector on
    // the screen offers the same ids, and with two areas rendered the option
    // text matches twice.
    render(<Harness value={oneArea()} onEdit={onEdit} />);

    await userEvent.click(screen.getByTestId('risk-area-conversion'));
    await userEvent.click(screen.getByText('Customer churn (×2)'));

    const last = onEdit.mock.calls[onEdit.mock.calls.length - 1][0] as PackRiskConfigEdit;
    expect(last.areas?.conversion?.risk_categories).toEqual(['revenue_leak', 'customer_churn']);
    // Keyed by area id, and only the area the reviewer touched: the save
    // writes what changed and leaves everything else exactly as generated.
    expect(Object.keys(last.areas ?? {})).toEqual(['conversion']);
  });

  // The server applies an area's entry WHOLE: a field the entry does not carry
  // is cleared, the same way the taxonomy is sent whole. That makes this
  // seeding load-bearing rather than a convenience — an entry built from the
  // reviewer's keystrokes alone would arrive without the override and silently
  // remove it, with the save reporting success.
  it('carries an untouched override along with a changed mapping', async () => {
    const onEdit = jest.fn();
    const withOverride = (): DomainPack => ({
      ...oneArea(),
      analysis_areas: {
        base: [{ ...oneArea().analysis_areas.base[0], severity_weight: 1.5 }],
        categories: {},
      },
    });
    render(<Harness value={withOverride()} onEdit={onEdit} />);

    await userEvent.click(screen.getByTestId('risk-area-conversion'));
    await userEvent.click(screen.getByText('Customer churn (×2)'));

    const last = onEdit.mock.calls[onEdit.mock.calls.length - 1][0] as PackRiskConfigEdit;
    expect(last.areas?.conversion?.risk_categories).toEqual(['revenue_leak', 'customer_churn']);
    expect(last.areas?.conversion?.severity_weight).toBe(1.5);
  });

  // Clearing must produce null — "no override" — and not 0, which is not a
  // legal weight and is the one value that would remove every finding in the
  // area from the ranking.
  it('clears an override to null rather than to zero', async () => {
    const onEdit = jest.fn();
    render(<Harness onEdit={onEdit} />);

    await userEvent.clear(screen.getByTestId('risk-area-weight-repeat'));

    const last = onEdit.mock.calls[onEdit.mock.calls.length - 1][0] as PackRiskConfigEdit;
    expect(last.areas?.repeat).toBeDefined();
    expect(last.areas?.repeat?.severity_weight).toBeNull();
    // And it survives JSON encoding as null, which is what the server reads
    // as "clear it". `undefined` would be dropped and read as "leave it".
    expect(JSON.stringify(last)).toContain('"severity_weight":null');
  });

  // A project's own weight per category WINS over the pack's — the scorer
  // resolves the override first and acceptance preserves it. So a label built
  // from the pack alone states the opposite of what a run will do, and the
  // number beside it is inert.
  //
  // Reviewing a secondary datasource's pack on a project that has been running
  // for months is where this happens; a project in primary onboarding has no
  // overrides to have.
  it('labels a category with the weight the scorer will apply', async () => {
    render(
      <MantineProvider>
        <PackRiskConfig
          pack={oneArea()}
          edit={{}}
          onChange={jest.fn()}
          onSave={jest.fn()}
          saving={false}
          categoryWeights={{ revenue_leak: 0.5 }}
        />
      </MantineProvider>,
    );

    // The mapping picker offers the effective weight, not the declared 2.5.
    // getAllByText because a selected option renders twice under Mantine — as
    // the pill and as the dropdown row.
    await userEvent.click(screen.getByTestId('risk-area-conversion'));
    expect(screen.getAllByText('Revenue leakage (×0.5)').length).toBeGreaterThan(0);
    expect(screen.queryByText('Revenue leakage (×2.5)')).not.toBeInTheDocument();
    // And the weight input says plainly that editing it changes nothing.
    const note = screen.getByTestId('risk-weight-overridden-revenue_leak');
    expect(note).toBeInTheDocument();
    // The note states the fact and stops. It used to end "change it on the
    // playbook page" — a page that reads these weights and saves only the
    // prompts document, so the reviewer was sent to a control that does not
    // exist. Asserting the testid alone let that ship, which is why the words
    // are asserted here.
    expect(note).toHaveTextContent('wins over the pack');
    expect(note).not.toHaveTextContent(/playbook/i);
    // A category the project says nothing about is unaffected.
    expect(screen.queryByTestId('risk-weight-overridden-customer_churn')).not.toBeInTheDocument();
  });

  it('offers the platform-wide categories beside the pack’s own', async () => {
    render(<Harness value={oneArea()} />);
    await userEvent.click(screen.getByTestId('risk-area-conversion'));
    for (const id of ['compliance', 'security', 'data quality']) {
      expect(screen.getByText(id)).toBeInTheDocument();
    }
    // And the pack's own, with the weight each contributes, so a reviewer
    // choosing one can see what it is worth. getAllBy, because the area is
    // already mapped to it: the selected pill carries the same label as the
    // option in the list.
    expect(screen.getAllByText('Revenue leakage (×2.5)').length).toBeGreaterThan(0);
  });

  // A pack generated before this change declares no taxonomy. The block has
  // to say so rather than render an empty table that reads as broken, and the
  // areas must still be mappable to the platform's own ids.
  it('explains a pack that declares no taxonomy', async () => {
    render(<Harness value={{ ...oneArea(), risk_taxonomy: undefined }} />);
    expect(screen.getByTestId('risk-config-no-taxonomy')).toBeInTheDocument();
    expect(screen.queryByTestId('risk-taxonomy')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('risk-area-conversion'));
    expect(screen.getByText('compliance')).toBeInTheDocument();
  });

  it('saves on request', async () => {
    const onSave = jest.fn();
    render(<Harness onSave={onSave} />);
    await userEvent.click(screen.getByTestId('risk-config-save'));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  // A rejected weight has to say what is wrong, in the editor, with the
  // reviewer's values still in it — the server lists the issues and this is
  // where they are read.
  it('shows the server’s refusal without discarding the edit', () => {
    render(
      <MantineProvider>
        <PackRiskConfig
          pack={pack()}
          edit={{ risk_taxonomy: [{ id: 'revenue_leak', label: 'Revenue leakage', weight: 4 }] }}
          onChange={jest.fn()}
          onSave={jest.fn()}
          saving={false}
          error={'risk_taxonomy[0] ("revenue_leak"): weight 4 is outside (0, 3]'}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-config-error')).toHaveTextContent('outside (0, 3]');
    expect(screen.getByTestId('risk-weight-revenue_leak')).toHaveValue('4');
  });

  // The confirmation is as loud as the refusal, and this pins it.
  //
  // It was a dimmed caption, three lines under the Save button and the same
  // size and colour as the explanatory paragraph above it. A reviewer who had
  // just seen the red alert on a save conflict reported missing the success
  // entirely — on the one screen where a save that quietly did not land costs
  // a weight the project keeps for good. Asserting the testid alone would not
  // have caught that, because the testid never moved.
  it('confirms a save as prominently as it reports a refusal', () => {
    const render1 = (props: Partial<React.ComponentProps<typeof PackRiskConfig>>) => render(
      <MantineProvider>
        <PackRiskConfig
          pack={pack()} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false} {...props}
        />
      </MantineProvider>,
    );

    const { unmount } = render1({ saved: true });
    const ok = screen.getByTestId('risk-config-saved');
    expect(ok).toHaveTextContent('Risk settings saved.');
    expect(ok).toHaveAttribute('role', 'alert');
    unmount();

    render1({ error: 'nope' });
    expect(screen.getByTestId('risk-config-error')).toHaveAttribute('role', 'alert');
  });

  // An error wins: a save that was refused has not been saved, and showing
  // both would say otherwise.
  it('does not claim success while an error is on screen', () => {
    render(
      <MantineProvider>
        <PackRiskConfig
          pack={pack()} edit={{}} onChange={jest.fn()} onSave={jest.fn()}
          saving={false} saved error={'the pack changed while this edit was being saved'}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-config-error')).toBeInTheDocument();
    expect(screen.queryByTestId('risk-config-saved')).not.toBeInTheDocument();
  });
});

// --- Round 1 review: the two races a slow save opened --------------------

describe('PackRiskConfig while a save is in flight', () => {
  // A parent clears its pending edit when the save resolves, so an edit typed
  // in between would be reset and reported as saved while never having been
  // submitted. Blocking the input is the one version of this with nothing to
  // get wrong — the save is a small PUT, not an LLM call.
  it('disables every input so no edit can be made and then discarded', () => {
    render(
      <MantineProvider>
        <PackRiskConfig
          pack={pack()}
          edit={{}}
          onChange={jest.fn()}
          onSave={jest.fn()}
          saving
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-weight-revenue_leak')).toBeDisabled();
    expect(screen.getByTestId('risk-area-conversion')).toBeDisabled();
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();
  });

  it('leaves them editable when no save is in flight', () => {
    render(
      <MantineProvider>
        <PackRiskConfig
          pack={pack()}
          edit={{}}
          onChange={jest.fn()}
          onSave={jest.fn()}
          saving={false}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-weight-revenue_leak')).not.toBeDisabled();
    expect(screen.getByTestId('risk-area-conversion')).not.toBeDisabled();
    expect(screen.getByTestId('risk-area-weight-conversion')).not.toBeDisabled();
  });
});
