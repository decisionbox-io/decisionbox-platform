/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import CorrelationSummary from '@/components/projects/CorrelationSummary';
import { warehousesApi, AnchorReport, BindingsResponse } from '@/lib/warehouses-api';

jest.mock('@/lib/warehouses-api', () => ({
  ...jest.requireActual('@/lib/warehouses-api'),
  warehousesApi: { bindings: jest.fn(), bindingFields: jest.fn(), curateBinding: jest.fn() },
}));

const bindings = warehousesApi.bindings as jest.Mock;

function anchor(over: Partial<AnchorReport> = {}): AnchorReport {
  return {
    anchor_id: 'default',
    anchor_label: 'Warehouse',
    indexed: true,
    report: {},
    message: '',
    ...over,
  };
}

function reply(over: Partial<BindingsResponse>): BindingsResponse {
  return {
    applicable: true,
    indexed: true,
    datasource_id: 'wh_analytics',
    anchors: [anchor()],
    message: '',
    ...over,
  };
}

beforeEach(() => bindings.mockReset());

// Mantine components read their theme from context, so every render goes
// through the provider the app wraps them in.
function mount(revision = 0, warehouseId = 'wh_analytics') {
  return render(
    <MantineProvider>
      <CorrelationSummary projectId="p1" warehouseId={warehouseId} revision={revision} canEdit />
    </MantineProvider>,
  );
}

describe('CorrelationSummary', () => {
  // A system of record does not depend on a shared key, so the question does
  // not arise and the panel must not invent a place for itself on the card.
  it('renders nothing for a data source that can carry the project', async () => {
    bindings.mockResolvedValue(reply({ applicable: false, anchors: [], message: 'carries on its own' }));
    mount(0, 'default');
    await waitFor(() => expect(bindings).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/carries on its own/)).not.toBeInTheDocument();
  });

  // The case the customer most needs to hear and is least likely to notice:
  // everything still works, it just answers a weaker question. It must not take
  // a click to reach, which is why the verdict stays on the card.
  it('shows the aggregate-only ceiling on the card itself', async () => {
    bindings.mockResolvedValue(reply({
      message: 'Only aggregate correlation is available: totals can be compared per day.',
      anchors: [anchor({
        report: { grain: 'aggregate' },
        message: 'Only aggregate correlation is available: totals can be compared per day.',
      })],
    }));
    mount();
    expect(await screen.findByText(/Only aggregate correlation is available/)).toBeInTheDocument();
    expect(screen.getByText(/Correlation with Warehouse/)).toBeInTheDocument();
  });

  // The ceiling is the BEST anchor, not what every anchor agrees on. Asking
  // whether they all said aggregate left a project reporting aggregate and
  // none coloured blue, which reads as "a real key was found".
  it('keeps the warning when the best anchor is still only aggregate', async () => {
    bindings.mockResolvedValue(reply({
      message: 'Only aggregate correlation is available with Warehouse.',
      anchors: [
        anchor({ report: { grain: 'aggregate' }, message: 'aggregate only' }),
        anchor({ anchor_id: 'wh_billing', anchor_label: 'Billing DB', report: { grain: 'none' }, message: 'no key' }),
      ],
    }));
    mount();
    const alert = (await screen.findByText(/Only aggregate correlation/)).closest('[class*="mantine-Alert-root"]');
    expect(alert).toHaveAttribute('data-variant', 'light');
    expect(alert?.className).toMatch(/Alert/);
    // Mantine renders the colour as a CSS variable on the root element.
    expect(alert?.getAttribute('style') || '').toMatch(/yellow/);
  });

  // A warning colour that depends on one anchor would be wrong on a project
  // with several: a second warehouse that supports a transaction key means the
  // ceiling is not aggregate, whatever the first one says.
  it('drops the aggregate-only warning when another anchor does better', async () => {
    bindings.mockResolvedValue(reply({
      message: 'Correlation looks available at transaction grain with Billing DB.',
      anchors: [
        anchor({ report: { grain: 'aggregate' }, message: 'aggregate only' }),
        anchor({ anchor_id: 'wh_billing', anchor_label: 'Billing DB', report: { grain: 'transaction' }, message: 'transaction' }),
      ],
    }));
    mount();
    await screen.findByText(/transaction grain with Billing DB/);
    expect(screen.getByText(/Correlation with 2 data sources/)).toBeInTheDocument();
  });

  // "Not known yet" must read as its own state rather than as a verdict of
  // none — the two mean opposite things to someone deciding whether to connect
  // a source.
  it('shows the not-known-yet state without a verdict', async () => {
    bindings.mockResolvedValue(reply({
      indexed: false,
      anchors: [anchor({ indexed: false, message: 'Not known yet — index this project, then check again.' })],
      message: 'Not known yet — index this project, then check again.',
    }));
    mount();
    expect(await screen.findByText(/Correlation not known yet/)).toBeInTheDocument();
  });

  // The detail — and everything that changes it — lives behind one click, so
  // the card stays a verdict rather than a control panel.
  it('opens the review modal', async () => {
    bindings.mockResolvedValue(reply({
      message: 'Correlation looks available at transaction grain.',
      anchors: [anchor({
        report: {
          grain: 'transaction',
          candidates: [{
            family: 'Ecommerce', grain: 'transaction',
            source_fields: ['transactionId'],
            anchor_columns: [{ table: 'orders', name: 'order_id' }],
          }],
        },
        message: 'Correlation looks available at transaction grain.',
      })],
    }));
    mount();
    // Not on the card: the pairings are detail.
    await screen.findByText(/transaction grain/);
    expect(screen.queryByText(/orders\.order_id/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Review correlation/ }));
    expect(await screen.findByText(/transactionId ↔ orders\.order_id/)).toBeInTheDocument();
  });

  // The whole point of the revision key. Editing a connection leaves the
  // datasource id alone while making the server's answer stale — it marks the
  // schema index needing a re-run — so a panel keyed only on the id would keep
  // a confident transaction-grain claim on screen for a connection that no
  // longer exists as described.
  it('refetches when the data sources are written to', async () => {
    bindings.mockResolvedValue(reply({
      message: 'Correlation looks available at transaction grain.',
      anchors: [anchor({ report: { grain: 'transaction' }, message: 'Correlation looks available at transaction grain.' })],
    }));
    const { rerender } = mount(0);
    await screen.findByText(/transaction grain/);

    bindings.mockResolvedValue(reply({
      indexed: false,
      anchors: [anchor({ indexed: false, message: 'Not known yet — this project\'s data sources have changed since they were last indexed.' })],
      message: 'Not known yet — this project\'s data sources have changed since they were last indexed.',
    }));
    rerender(
      <MantineProvider>
        <CorrelationSummary projectId="p1" warehouseId="wh_analytics" revision={1} canEdit />
      </MantineProvider>,
    );

    expect(await screen.findByText(/changed since they were last indexed/)).toBeInTheDocument();
    expect(screen.queryByText(/transaction grain/)).not.toBeInTheDocument();
    expect(bindings).toHaveBeenCalledTimes(2);
  });

  // Context, not function. A failed read must not take the page down with it.
  it('renders nothing when the read fails', async () => {
    bindings.mockRejectedValue(new Error('boom'));
    mount();
    await waitFor(() => expect(bindings).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
