/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import CorrelationModal from '@/components/projects/CorrelationModal';
import {
  warehousesApi, AnchorReport, BindingCandidate, BindingsResponse,
} from '@/lib/warehouses-api';

jest.mock('@/lib/warehouses-api', () => ({
  ...jest.requireActual('@/lib/warehouses-api'),
  warehousesApi: { curateBinding: jest.fn(), clearBinding: jest.fn(), bindingFields: jest.fn() },
}));

const curate = warehousesApi.curateBinding as jest.Mock;
const clear = warehousesApi.clearBinding as jest.Mock;
const fields = warehousesApi.bindingFields as jest.Mock;

const ecommerce: BindingCandidate = {
  family: 'Ecommerce',
  grain: 'transaction',
  source_fields: ['transactionId'],
  anchor_columns: [{ table: 'orders', name: 'order_id' }],
};

function anchor(over: Partial<AnchorReport> = {}): AnchorReport {
  return {
    anchor_id: 'default',
    anchor_label: 'Warehouse',
    indexed: true,
    report: { grain: 'transaction', candidates: [ecommerce] },
    message: 'Correlation looks available at transaction grain.',
    ...over,
  };
}

function info(anchors: AnchorReport[]): BindingsResponse {
  return {
    applicable: true,
    indexed: true,
    datasource_id: 'wh_analytics',
    datasource_label: 'Web analytics',
    anchors,
    message: '',
  };
}

function mount(anchors: AnchorReport[], canEdit = true, onChanged = jest.fn()) {
  render(
    <MantineProvider>
      <CorrelationModal
        opened
        onClose={jest.fn()}
        projectId="p1"
        warehouseId="wh_analytics"
        info={info(anchors)}
        canEdit={canEdit}
        onChanged={onChanged}
      />
    </MantineProvider>,
  );
  return onChanged;
}

// The verdict is the badge; who reached it is a footnote on hover, because a
// line under the badge wrapped the name and made every decided row two lines
// tall.
async function attributionOn(verdict: string): Promise<string> {
  await userEvent.hover(screen.getByText(verdict));
  return (await screen.findByRole('tooltip')).textContent || '';
}

beforeEach(() => {
  curate.mockReset().mockResolvedValue({});
  clear.mockReset().mockResolvedValue({ id: 'o1' });
  fields.mockReset().mockResolvedValue({
    source_fields: ['transactionId', 'customEvent:loyalty_ref'],
    anchor_columns: { orders: ['order_id', 'loyalty_number'] },
  });
});

describe('CorrelationModal', () => {
  // Reporting one anchor made the other invisible, so nobody could see the
  // pairing they needed to reject. Each gets its own section, because a
  // decision is per anchor for exactly that reason.
  it('renders a section per anchoring data source', () => {
    mount([anchor(), anchor({ anchor_id: 'wh_billing', anchor_label: 'Billing DB' })]);
    expect(screen.getByText('Warehouse')).toBeInTheDocument();
    expect(screen.getByText('Billing DB')).toBeInTheDocument();
    expect(screen.getAllByText(/transactionId ↔ orders\.order_id/)).toHaveLength(2);
  });

  it('records a rejection against the anchor whose section it was made in', async () => {
    mount([anchor(), anchor({ anchor_id: 'wh_billing', anchor_label: 'Billing DB' })]);
    await userEvent.click(screen.getAllByRole('button', { name: /Reject/ })[1]);

    await waitFor(() => expect(curate).toHaveBeenCalledTimes(1));
    expect(curate).toHaveBeenCalledWith('p1', 'wh_analytics', {
      anchor_id: 'wh_billing',
      source_field: 'transactionId',
      anchor_columns: [{ table: 'orders', name: 'order_id' }],
      state: 'rejected',
    });
  });

  // The server merges detection with the decisions; guessing the merged answer
  // in the browser would be a second implementation of it.
  it('asks the card to re-read after a decision', async () => {
    const onChanged = mount([anchor()]);
    await userEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('shows who confirmed a pairing, and stops offering to confirm it again', async () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [{ ...ecommerce, confirmed: true, decided_by: 'ada@example.com', decision_id: 'c1' }],
      },
    })]);
    expect(await attributionOn('Confirmed')).toContain('Confirmed by ada@example.com');
    expect(screen.queryByRole('button', { name: /Confirm/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reject/ })).toBeInTheDocument();
  });

  // Undoing a confirmation is not rejecting it: one puts the pairing back to
  // matched-by-name, the other asserts it does not hold. Somebody who confirmed
  // the wrong row would otherwise have to record a claim they do not believe in
  // order to take back one they did.
  it('takes back a confirmation without asserting the opposite', async () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [{ ...ecommerce, confirmed: true, decided_by: 'ada@example.com', decision_id: 'c1' }],
      },
    })]);
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith('p1', 'wh_analytics', 'c1'));
    expect(curate).not.toHaveBeenCalled();
  });

  // A rejection is kept and shown rather than dropped: a decision that vanished
  // from the page could not be revisited, and the customer would have no way to
  // tell a rejected pairing from one that was never proposed. It is a row in
  // the table, not a list underneath it — the same pairing carrying a different
  // verdict, with its grain and its way back in the same columns as the rest.
  it('keeps a rejected pairing in the table, with a way back', async () => {
    mount([anchor({
      report: {
        grain: 'none',
        candidates: [],
        rejected: [{ ...ecommerce, decided_by: 'grace@example.com', decision_id: 'd1' }],
      },
      message: 'No usable shared key remains.',
    })]);
    expect(await attributionOn('Rejected')).toContain('Rejected by grace@example.com');
    expect(screen.getByText(/transactionId ↔ orders\.order_id/)).toBeInTheDocument();

    // Undo CLEARS the decision. Storing a confirmation instead would turn
    // "I take that back" into "I certify this pairing" — a claim the person
    // undoing a rejection has not made.
    await userEvent.click(screen.getByRole('button', { name: /Undo/ }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith('p1', 'wh_analytics', 'd1'));
    expect(curate).not.toHaveBeenCalled();
  });

  // Detection never proposed a declared pairing, so a rejection against one
  // produces no candidate, no rejection and no staleness: the row is held in
  // the store, rendered nowhere, and unreachable. Removing it is the only
  // action that means anything.
  it('removes a declared pairing rather than rejecting it', async () => {
    mount([anchor({
      report: {
        grain: 'customer',
        candidates: [{
          family: 'Manual', grain: 'customer',
          source_fields: ['customEvent:loyalty_ref'],
          anchor_columns: [{ table: 'orders', name: 'loyalty_number' }],
          manual: true, decided_by: 'ada@example.com', decision_id: 'm1',
        }],
      },
    })]);
    expect(screen.queryByRole('button', { name: /Reject/ })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Remove/ }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith('p1', 'wh_analytics', 'm1'));
    expect(curate).not.toHaveBeenCalled();
  });

  // A decision is recorded per source field, and an undecided row can show
  // several spellings of one key. Acting on the first alone would leave the
  // rest of the row the user pressed exactly as it was.
  it('applies a row action to every field the row shows', async () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [{ ...ecommerce, source_fields: ['transactionId', 'order_ref'] }],
      },
    })]);
    await userEvent.click(screen.getByRole('button', { name: /Reject/ }));

    await waitFor(() => expect(curate).toHaveBeenCalledTimes(2));
    expect(curate).toHaveBeenCalledWith('p1', 'wh_analytics',
      expect.objectContaining({ state: 'rejected', source_field: 'transactionId' }));
    expect(curate).toHaveBeenCalledWith('p1', 'wh_analytics',
      expect.objectContaining({ state: 'rejected', source_field: 'order_ref' }));
  });

  // A decision whose two sides are no longer both in the index has stopped
  // applying. It is neither silently kept nor dropped: it is shown, so the
  // person who made it can make it again or let it go.
  it('lists decisions that need re-confirming', async () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [ecommerce],
        stale: [{
          id: 'o1', source_field: 'customEvent:loyalty_ref', state: 'manual',
          anchor_columns: [{ table: 'orders', name: 'gone' }], stale: true,
        }],
      },
    })]);
    expect(screen.getByText(/Needs re-confirmation/)).toBeInTheDocument();
    expect(screen.getByText(/customEvent:loyalty_ref ↔ orders\.gone/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Discard/ }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith('p1', 'wh_analytics', 'o1'));
  });

  // A pairing detection cannot find at all: the conventional names it
  // recognises are a curated list, and a real key nobody conventionally shares
  // falls outside it. The author picks the grain because no family implies one.
  it('declares an exact pairing, loading the pickers only when asked', async () => {
    const onChanged = mount([anchor()]);
    expect(fields).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: /Add an exact pairing/ }));
    await waitFor(() => expect(fields).toHaveBeenCalledWith('p1', 'wh_analytics', 'default'));

    // Mantine points the label at both the input and the listbox it opens, so
    // the selector pins which one is being clicked.
    const picker = async (label: string) => screen.findByLabelText(label, { selector: 'input' });
    await userEvent.click(await picker('Field on this data source'));
    await userEvent.click(await screen.findByText('customEvent:loyalty_ref'));
    await userEvent.click(await picker('Table'));
    await userEvent.click(await screen.findByText('orders'));
    await userEvent.click(await picker('Column'));
    await userEvent.click(await screen.findByText('loyalty_number'));
    await userEvent.click(await picker('Correlates at'));
    await userEvent.click(await screen.findByText(/Customer — a person or account/));

    await userEvent.click(screen.getByRole('button', { name: /Record pairing/ }));
    await waitFor(() => expect(curate).toHaveBeenCalledWith('p1', 'wh_analytics', {
      anchor_id: 'default',
      source_field: 'customEvent:loyalty_ref',
      anchor_columns: [{ table: 'orders', name: 'loyalty_number' }],
      state: 'manual',
      grain: 'customer',
    }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  // A confirmation changes what the agent is told about a correlation. A viewer
  // reads the report; they do not get to change what it asserts.
  it('gives a viewer the report and none of the controls', async () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [ecommerce],
        rejected: [{ ...ecommerce, source_fields: ['order_ref'], decided_by: 'grace@example.com', decision_id: 'd1' }],
      },
    })], false);
    expect(screen.getByText(/transactionId ↔ orders\.order_id/)).toBeInTheDocument();
    expect(screen.getByText(/order_ref ↔ orders\.order_id/)).toBeInTheDocument();
    expect(await attributionOn('Rejected')).toContain('by grace@example.com');
    for (const name of [/Confirm/, /Reject/, /Undo/, /Remove/, /Add an exact pairing/]) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  // Detection orders the candidates by grain, which says nothing about what
  // anybody decided — so a table read top to bottom mixed the rows that want
  // something from the reader in with the settled ones, and the rejected ones
  // were somewhere else entirely.
  it('puts the rows awaiting a decision first, and the rejected ones last', () => {
    mount([anchor({
      report: {
        grain: 'transaction',
        candidates: [
          ecommerce,
          {
            family: 'Customer', grain: 'customer', source_fields: ['userId'],
            anchor_columns: [{ table: 'customers', name: 'customer_id' }],
            confirmed: true, decided_by: 'ada@example.com', decision_id: 'c1',
          },
          {
            family: 'Manual', grain: 'customer', source_fields: ['customEvent:loyalty_ref'],
            anchor_columns: [{ table: 'orders', name: 'loyalty_number' }],
            manual: true, decided_by: 'ada@example.com', decision_id: 'm1',
          },
        ],
        rejected: [{
          family: 'Marketing', grain: 'campaign', source_fields: ['campaignId'],
          anchor_columns: [{ table: 'orders', name: 'campaign_id' }],
          decided_by: 'grace@example.com', decision_id: 'd1',
        }],
      },
    })]);

    const body = screen.getAllByRole('row').slice(1).map((r) => r.textContent || '');
    const at = (field: string) => body.findIndex((t) => t.includes(field));
    expect(at('transactionId')).toBe(0);
    expect(at('userId')).toBe(1);
    expect(at('customEvent:loyalty_ref')).toBe(2);
    expect(at('campaignId')).toBe(3);
  });

  // A family groups the keys that correlate at one grain and can match several
  // of them, so family+grain is not an identity — and curation splits one
  // family's candidate further, by what was decided about each spelling. A key
  // that collided would mis-reconcile the rows on every refresh.
  it('gives every row its own key when one family matches more than once', () => {
    // Asserted on the warning rather than on the rows: React renders both
    // children either way and only complains, so a test that checked the text
    // would pass against the collision it is here to catch.
    const warn = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mount([anchor({
        report: {
          grain: 'aggregate',
          candidates: [
            {
              family: 'Fallback', grain: 'aggregate', source_fields: ['date'],
              anchor_columns: [{ table: 'orders', name: 'order_date' }],
            },
            {
              family: 'Fallback', grain: 'aggregate', source_fields: ['country'],
              anchor_columns: [{ table: 'customers', name: 'country' }],
            },
          ],
        },
      })]);
      expect(screen.getByText(/orders\.order_date/)).toBeInTheDocument();
      expect(screen.getByText(/customers\.country/)).toBeInTheDocument();
      const duplicates = warn.mock.calls.filter(
        (args) => typeof args[0] === 'string' && args[0].includes('same key'),
      );
      expect(duplicates).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  // An unindexed anchor has no names to pick from, so there is nothing to
  // declare a pairing against.
  it('does not offer to declare a pairing against an unindexed anchor', () => {
    mount([anchor({ indexed: false, report: {}, message: 'Not known yet — index this project.' })]);
    expect(screen.getByText(/Not indexed/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add an exact pairing/ })).not.toBeInTheDocument();
  });
});
