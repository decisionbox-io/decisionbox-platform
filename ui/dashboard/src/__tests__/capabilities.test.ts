import { resolveCapabilities } from '@/lib/capabilities';
import { FEATURES } from '@/lib/features';

const mFetch = jest.fn();
global.fetch = mFetch as unknown as typeof fetch;

describe('resolveCapabilities (#216) — server endpoint', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.NEXT_PUBLIC_DEPLOYMENT_MODE;
    delete process.env.NEXT_PUBLIC_UPGRADE_URL;
    delete process.env.NEXT_PUBLIC_CONTACT_URL;
  });

  it('reads the capabilities endpoint once and maps the response', async () => {
    mFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        deployment_mode: 'cloud',
        upgrade_url: 'https://portal.example/new',
        contact_url: 'mailto:hi@example.com',
        features: { 'knowledge-sources': true, 'executive-summary': false, governance: true },
      }),
    });

    const caps = await resolveCapabilities();

    expect(mFetch).toHaveBeenCalledWith(
      '/api/v1/capabilities',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
    expect(caps.mode).toBe('cloud');
    expect(caps.upgradeUrl).toBe('https://portal.example/new');
    expect(caps.contactUrl).toBe('mailto:hi@example.com');
    expect(caps.enabled['knowledge-sources']).toBe(true);
    expect(caps.enabled['executive-summary']).toBe(false);
    expect(caps.enabled['governance']).toBe(true);
    expect(caps.failed).toBeUndefined();
  });

  it('fails OPEN (every feature available) when the endpoint errors', async () => {
    mFetch.mockRejectedValueOnce(new Error('boom'));
    const caps = await resolveCapabilities();
    for (const f of FEATURES) {
      expect(caps.enabled[f.key]).toBe(true);
    }
    expect(caps.mode).toBe('onprem'); // env default
    expect(caps.failed).toBe(true);
  });

  it('fails open on a non-2xx response', async () => {
    mFetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
    const caps = await resolveCapabilities();
    expect(caps.enabled['governance']).toBe(true);
    expect(caps.failed).toBe(true);
  });

  it('falls back to env/default CTA URLs when the response omits them', async () => {
    process.env.NEXT_PUBLIC_UPGRADE_URL = 'https://env.example/up';
    mFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ features: {} }) });
    const caps = await resolveCapabilities();
    expect(caps.upgradeUrl).toBe('https://env.example/up');
    expect(caps.contactUrl).toBe('mailto:sales@decisionbox.io'); // default
  });
});
