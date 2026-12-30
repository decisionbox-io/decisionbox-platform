/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import WarehousePackGenModal from '@/components/projects/WarehousePackGenModal';
import { api } from '@/lib/api';
import { packGenApi, WAREHOUSE_PACK_GEN_DONE } from '@/lib/packgen-api';
import type { Warehouse } from '@/lib/warehouses-api';

// A SECONDARY datasource's draft review, which is a different component from
// the project-level panel with its own save handler.
//
// Here because the two surfaces are where the stale-screen defect actually
// reaches a user, and a fix wired into one of them is a fix that silently
// does not apply to the other. The project-level half is covered in
// packgen-risk-stale-pack; this is the same question asked of the modal.

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/lib/api', () => ({
  api: {
    getDomainPack: jest.fn(),
    listDomainPacks: jest.fn().mockResolvedValue([]),
    getAppConfig: jest.fn().mockResolvedValue({}),
    getSchemaIndexStatus: jest.fn().mockResolvedValue({ status: 'ready' }),
  },
}));
jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return {
    ...actual,
    packGenApi: {
      getProject: jest.fn().mockResolvedValue({ category_weights: {} }),
      warehouseSetRiskConfig: jest.fn().mockResolvedValue({ pack_slug: 'crm-pack', areas: 1 }),
      warehouseRegenerateSection: jest.fn(),
      warehouseGenerate: jest.fn(),
      warehouseCancel: jest.fn(),
      warehouseAccept: jest.fn(),
    },
  };
});

const warehouse = { id: 'wh_b', label: 'CRM', domain: 'crm-pack' } as unknown as Warehouse;

const pack = (hash?: string) => ({
  id: 'pk1',
  slug: 'crm-pack',
  name: 'CRM',
  description: 'The CRM.',
  version: '0.1.0',
  author: 'Acme',
  source_url: '',
  is_published: false,
  categories: [],
  risk_taxonomy: [{ id: 'revenue_leak', label: 'Revenue leakage', weight: 2.5 }],
  prompts: { base: { base_context: 'c', exploration: 'e', recommendations: 'r' }, categories: {} },
  analysis_areas: {
    base: [{
      id: 'pipeline', name: 'Pipeline', description: 'Deals.',
      keywords: ['deals'], priority: 1, risk_categories: ['revenue_leak'], prompt: 'p',
    }],
    categories: {},
  },
  profile_schema: { base: {}, categories: {} },
  created_at: '',
  updated_at: '',
  ...(hash === undefined ? {} : { risk_config_hash: hash }),
});

// queueReads drives api.getDomainPack from an explicit list rather than a
// chained mockResolvedValueOnce: a once-queue is an implementation, so it
// survives jest.clearAllMocks() and can carry an unused entry into the next
// test, and an exhausted mock resolves `undefined` instantly. Throwing beats
// inventing an answer.
function queueReads(...values: unknown[]) {
  const queue = [...values];
  (api.getDomainPack as jest.Mock).mockImplementation(() => {
    if (queue.length === 0) throw new Error('getDomainPack called more times than the test queued');
    return Promise.resolve(queue.shift());
  });
}

async function openForReview(hash?: string) {
  (api.getDomainPack as jest.Mock).mockResolvedValue(pack(hash));
  render(
    <MantineProvider>
      <WarehousePackGenModal
        opened
        onClose={jest.fn()}
        projectId="p1"
        warehouse={warehouse}
        packState={{ state: WAREHOUSE_PACK_GEN_DONE }}
        schemaIndexStatus="ready"
        onChanged={jest.fn()}
      />
    </MantineProvider>,
  );
  await screen.findByTestId('risk-config-save');
}

const saveBody = () => {
  const calls = (packGenApi.warehouseSetRiskConfig as jest.Mock).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][2];
};

beforeEach(() => jest.clearAllMocks());

describe("a secondary datasource's risk save", () => {
  it('echoes the fingerprint of the pack it is showing', async () => {
    await openForReview('hash-wh');

    fireEvent.change(screen.getByTestId('risk-area-weight-pipeline'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    expect(saveBody()).toMatchObject({ risk_config_hash: 'hash-wh' });
  });

  // The modal repeats the project panel's wiring, so it repeats its hole: a
  // pending edit outlives the refresh a regeneration triggers, and pairing
  // that stale body with the refreshed fingerprint would have the server
  // accept a revert. Covered on both surfaces because a fix wired into one is
  // a fix that silently does not apply to the other.
  it('keeps the fingerprint an edit was composed against when the pack refreshes under it', async () => {
    queueReads(
      pack('hash-wh'),
      // The regeneration's read: someone else changed the risk configuration.
      { ...pack('hash-wh-2'), analysis_areas: { base: [{ ...pack().analysis_areas.base[0], severity_weight: 2 }], categories: {} } },
      // The save's own refresh.
      pack('hash-wh-2'),
    );
    (packGenApi.warehouseRegenerateSection as jest.Mock).mockResolvedValue({
      pack_slug: 'crm-pack', section: 'metadata', attempts: 1,
    });

    render(
      <MantineProvider>
        <WarehousePackGenModal
          opened
          onClose={jest.fn()}
          projectId="p1"
          warehouse={warehouse}
          packState={{ state: WAREHOUSE_PACK_GEN_DONE }}
          schemaIndexStatus="ready"
          onChanged={jest.fn()}
        />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    // Edited first, so the edit is anchored to hash-wh.
    fireEvent.change(screen.getByTestId('risk-area-weight-pipeline'), { target: { value: '3' } });

    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });
    await waitFor(() => {
      expect(screen.getByTestId('risk-config-save')).toBeEnabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    expect(saveBody()).toMatchObject({ risk_config_hash: 'hash-wh' });
  });

  it('sends none when the pack carries none', async () => {
    await openForReview(undefined);

    fireEvent.change(screen.getByTestId('risk-area-weight-pipeline'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    expect(saveBody()).not.toHaveProperty('risk_config_hash');
  });
});
