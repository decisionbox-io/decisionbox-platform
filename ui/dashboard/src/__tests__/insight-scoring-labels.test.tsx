/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PackRiskConfig from '@/components/projects/PackRiskConfig';
import { useCategoryWeightOverrides } from '@/lib/insight-scoring-api';
import { api, type DomainPack } from '@/lib/api';

let mockFeat = { enabled: true, loading: false };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({ useFeatureEnabled: () => mockFeat }));
jest.mock('@/lib/api', () => ({ api: { getProject: jest.fn() } }));

// The hook calls its own module's client, so the enterprise route is observed
// at the network boundary rather than by mocking an export the hook does not
// go through.
const mGet = jest.fn();
const mProject = api.getProject as jest.Mock;

beforeAll(() => {
  global.fetch = jest.fn(async (url: string) => {
    if (url === '/api/v1/projects/p1/insight-scoring') {
      try {
        const data = await mGet('p1');
        return { ok: true, status: 200, json: async () => ({ data }) };
      } catch (e) {
        return { ok: false, status: 500, json: async () => ({ error: (e as Error).message }) };
      }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
  }) as unknown as typeof fetch;
});

function Probe({ id }: { id: string }) {
  const w = useCategoryWeightOverrides(id);
  return <div data-testid="weights">{w === null ? 'unavailable' : w ? JSON.stringify(w) : 'none'}</div>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFeat = { enabled: true, loading: false };
});

describe('useCategoryWeightOverrides', () => {
  it('reads the override weights the server resolved when the feature is on', async () => {
    mGet.mockResolvedValue({ override_weights: { compliance: 3, billing: 0.5 } });
    render(<Probe id="p1" />);
    await waitFor(() => expect(screen.getByTestId('weights')).toHaveTextContent('{"compliance":3,"billing":0.5}'));
    expect(mGet).toHaveBeenCalledWith('p1');
    expect(mProject).not.toHaveBeenCalled();
  });

  it('hands consumers a map with no inherited members, so a category id like constructor reads nothing', async () => {
    mGet.mockResolvedValue({ override_weights: {} });
    function Capture() {
      const w = useCategoryWeightOverrides('p1');
      return <div data-testid="ctor">{w ? String(w['constructor']) : 'loading'}</div>;
    }
    render(<Capture />);
    await waitFor(() => expect(screen.getByTestId('ctor')).toHaveTextContent('undefined'));
  });

  it("falls back to the project's own weights when the feature is off, there being no resolved view to read", async () => {
    mockFeat = { enabled: false, loading: false };
    mProject.mockResolvedValue({ category_weights: { billing: 0.5 } });
    render(<Probe id="p1" />);
    await waitFor(() => expect(screen.getByTestId('weights')).toHaveTextContent('{"billing":0.5}'));
    expect(mGet).not.toHaveBeenCalled();
  });

  it('waits for capabilities, and a failed read is reported as unavailable, not as no overrides', async () => {
    mockFeat = { enabled: false, loading: true };
    const { rerender } = render(<Probe id="p1" />);
    expect(mGet).not.toHaveBeenCalled();
    expect(mProject).not.toHaveBeenCalled();

    mockFeat = { enabled: true, loading: false };
    mGet.mockRejectedValue(new Error('down'));
    rerender(<Probe id="p1" />);
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('weights')).toHaveTextContent('unavailable'));
  });
});

describe('useCategoryWeightOverrides refresh', () => {
  it('drops the previous answer on a re-read, so a failed refresh shows no stale overrides', async () => {
    mGet.mockResolvedValueOnce({ override_weights: { compliance: 3 } });
    const { rerender } = render(<RefreshProbe refreshKey="generating" />);
    await waitFor(() => expect(screen.getByTestId('weights')).toHaveTextContent('{"compliance":3}'));

    mGet.mockRejectedValueOnce(new Error('down'));
    rerender(<RefreshProbe refreshKey="pack_generation_done" />);
    await waitFor(() => expect(mGet).toHaveBeenCalledTimes(2));
    // Not the earlier map, and not "nothing applies" either: unavailable.
    await waitFor(() => expect(screen.getByTestId('weights')).toHaveTextContent('unavailable'));
  });
});

function RefreshProbe({ refreshKey }: { refreshKey: string }) {
  const w = useCategoryWeightOverrides('p1', refreshKey);
  return <div data-testid="weights">{w === null ? 'unavailable' : w ? JSON.stringify(w) : 'none'}</div>;
}

describe('PackRiskConfig override sentence', () => {
  const pack = {
    slug: 'clinic',
    risk_taxonomy: [{ id: 'compliance', label: 'Compliance', weight: 1 }],
    analysis_areas: { base: [], categories: {} },
  } as unknown as DomainPack;

  it('names the page that sets the weight winning over the pack', () => {
    render(
      <MantineProvider>
        <PackRiskConfig pack={pack} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false}
          categoryWeights={{ compliance: 3 }} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-weight-overridden-compliance'))
      .toHaveTextContent("Insight Scoring weights it ×3 for this project, which wins over the pack's.");
  });

  it('says the numbers are the pack own when the overrides could not be read', () => {
    render(
      <MantineProvider>
        <PackRiskConfig pack={pack} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false} categoryWeights={null} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-overrides-unavailable')).toHaveTextContent("the weights shown are the pack's own");
    expect(screen.queryByTestId('risk-weight-overridden-compliance')).not.toBeInTheDocument();
  });

  it('says the numbers are provisional while the overrides are loading', () => {
    render(
      <MantineProvider>
        <PackRiskConfig pack={pack} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('risk-overrides-loading')).toHaveTextContent("until then the weights shown are the pack's own");
  });

  it('labels each input the way the Playbook does', () => {
    const withArea = { ...pack, analysis_areas: { base: [{ id: 'consent', name: 'Consent' }], categories: {} } } as unknown as DomainPack;
    render(
      <MantineProvider>
        <PackRiskConfig pack={withArea} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false} categoryWeights={{}} />
      </MantineProvider>,
    );
    expect(screen.getByText('Severity weight')).toBeVisible();
    expect(screen.getByText('Risk categories')).toBeVisible();
    expect(screen.getByText('Severity weight override')).toBeVisible();
  });

  it('says nothing when no override applies to the category', () => {
    render(
      <MantineProvider>
        <PackRiskConfig pack={pack} edit={{}} onChange={jest.fn()} onSave={jest.fn()} saving={false} categoryWeights={{}} />
      </MantineProvider>,
    );
    expect(screen.queryByTestId('risk-weight-overridden-compliance')).not.toBeInTheDocument();
    expect(screen.queryByTestId('risk-overrides-loading')).not.toBeInTheDocument();
  });
});
