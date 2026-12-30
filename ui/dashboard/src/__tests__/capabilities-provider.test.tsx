/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { CapabilitiesProvider, useCapabilities } from '@/components/providers/CapabilitiesProvider';
import { resolveCapabilities } from '@/lib/capabilities';

// Keep initialCapabilityState real (env defaults); mock only the async resolver.
jest.mock('@/lib/capabilities', () => {
  const actual = jest.requireActual('@/lib/capabilities');
  return { ...actual, resolveCapabilities: jest.fn() };
});

const mResolve = resolveCapabilities as jest.Mock;

function Probe() {
  const { loading, enabled } = useCapabilities();
  return (
    <div>
      loading:{String(loading)} sources:{String(Boolean(enabled['knowledge-sources']))} bots:
      {String(Boolean(enabled.bots))}
    </div>
  );
}

describe('CapabilitiesProvider (#216)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('starts loading, then resolves loading=false with the map (one fetch, no params/role)', async () => {
    mResolve.mockResolvedValue({
      mode: 'onprem',
      enabled: { 'knowledge-sources': true },
      upgradeUrl: '',
      contactUrl: '',
    });

    render(
      <CapabilitiesProvider>
        <Probe />
      </CapabilitiesProvider>,
    );

    expect(screen.getByText(/loading:true/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/loading:false/)).toBeInTheDocument());
    expect(screen.getByText(/sources:true/)).toBeInTheDocument();
    expect(mResolve).toHaveBeenCalledTimes(1);
  });

  it('keeps the map it has when a re-check cannot read the endpoint', async () => {
    // The bots are not in the fail-open guess: a failed re-check on focus
    // used to take them away, and Home fell back to the overview.
    mResolve
      .mockResolvedValueOnce({ mode: 'onprem', enabled: { bots: true }, upgradeUrl: '', contactUrl: '' })
      .mockResolvedValueOnce({ mode: 'onprem', enabled: { 'knowledge-sources': true }, upgradeUrl: '', contactUrl: '', failed: true });

    render(
      <CapabilitiesProvider>
        <Probe />
      </CapabilitiesProvider>,
    );
    await waitFor(() => expect(screen.getByText(/bots:\s*true/)).toBeInTheDocument());

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mResolve).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/bots:\s*true/)).toBeInTheDocument();
    expect(screen.getByText(/sources:false/)).toBeInTheDocument();
  });
});
