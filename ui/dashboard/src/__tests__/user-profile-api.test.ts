import { LANGUAGES, LANGUAGE_SELECT_OPTIONS } from '@/lib/languages';
import {
  DEFAULT_LANGUAGE,
  LANGUAGE_OPTIONS,
  MISSING,
  calibrationMessage,
  shownDerived,
  unavailableMessage,
  userProfileApi,
} from '@/lib/user-profile-api';

const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => mockFetch.mockClear());

function mockJSON(status: number, body: unknown, ok = true) {
  mockFetch.mockResolvedValueOnce({ ok, status, json: async () => body });
}

describe('userProfileApi', () => {
  it('unwraps the data envelope', async () => {
    mockJSON(200, { data: { subject: 'alice', status: 'accepted' } });
    const p = await userProfileApi.get();
    expect(p).not.toBe(MISSING);
    expect((p as { subject: string }).subject).toBe('alice');
  });

  it('resolves MISSING on a 404 rather than throwing', async () => {
    // A 404 means VERSION SKEW and nothing else. The gate's correct response
    // is to render nothing, and a throw would make an older API look like a
    // failure in the console on every page load.
    mockJSON(404, { error: 'API error: 404' }, false);
    await expect(userProfileApi.get()).resolves.toBe(MISSING);
  });

  it('still throws on a real failure', async () => {
    mockJSON(500, { error: 'boom' }, false);
    await expect(userProfileApi.get()).rejects.toThrow('boom');
  });

  it('status "none" is a successful answer, not a missing endpoint', async () => {
    mockJSON(200, { data: { subject: 'alice', status: 'none' } });
    const p = await userProfileApi.get();
    expect(p).not.toBe(MISSING);
    expect((p as { status: string }).status).toBe('none');
  });

  it('returns undefined for a 204 delete', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) });
    await expect(userProfileApi.remove()).resolves.toBeUndefined();
    expect(mockFetch).toHaveBeenCalledWith('/api/v1/me/profile', expect.objectContaining({ method: 'DELETE' }));
  });

  it('sends the project id as a query parameter, encoded', async () => {
    mockJSON(200, { data: { available: false, reason: 'no_completed_run', offered: {} } });
    await userProfileApi.calibration('p/1 2');
    expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/me/profile/calibration?project_id=p%2F1%202');
  });

  it('omits the query parameter when no project is named', async () => {
    mockJSON(200, { data: { available: false, reason: 'no_project', offered: {} } });
    await userProfileApi.calibration();
    expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/me/profile/calibration');
  });

  it('wraps picks in the request shape the server reads', async () => {
    mockJSON(200, { data: { subject: 'alice' } });
    await userProfileApi.savePicks([{ kind: 'insight', ref: 'i1', verdict: 'relevant' }]);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).toEqual({ picks: [{ kind: 'insight', ref: 'i1', verdict: 'relevant' }] });
  });

  it('accept with no body still sends an object', async () => {
    mockJSON(200, { data: { subject: 'alice' } });
    await userProfileApi.accept();
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({});
  });

  it('encodes a subject in the admin erasure path', async () => {
    // Subjects are IdP strings like "auth0|abc" and "oidc:tenant/user".
    mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) });
    await userProfileApi.eraseFor('auth0|abc/def');
    expect(mockFetch.mock.calls[0][0]).toBe('/api/v1/user-profiles/auth0%7Cabc%2Fdef');
  });

  it('turns a network failure into an actionable message', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(userProfileApi.get()).rejects.toThrow(/Cannot connect to DecisionBox API/);
  });
});

describe('the language list', () => {
  it('is the project settings list, not a shorter one of its own', () => {
    // The bug this replaces: the profile offered two languages while a
    // project's output-language setting offered twenty. Same question, two
    // answers. Asserted against the shared module rather than a literal
    // count, so adding a language stays a one-file change.
    expect(LANGUAGE_OPTIONS).toEqual(LANGUAGE_SELECT_OPTIONS);
    expect(LANGUAGE_OPTIONS.length).toBe(LANGUAGES.length);
    expect(LANGUAGE_OPTIONS.length).toBeGreaterThan(2);
  });

  it('carries the values the prompt is given, not locale tags', () => {
    // The server writes this verbatim into the generation prompt and the
    // project API splices the same vocabulary into {{LANGUAGE}}. A tag
    // ("tr") in one place and a name ("Turkish") in the other is the drift
    // this closes.
    const values = LANGUAGE_OPTIONS.map((o) => o.value);
    expect(values).toContain('English');
    expect(values).toContain('Turkish');
    expect(values).not.toContain('en');
    expect(values).not.toContain('tr');
  });

  it('defaults to what an unset project resolves to', () => {
    expect(DEFAULT_LANGUAGE).toBe('English');
  });
});

describe('the explanation helpers', () => {
  it('gives each unavailable reason its own sentence', () => {
    // A single "generation failed" would send somebody to support for a
    // project nobody has configured yet.
    const messages = (['no_project', 'not_configured', 'provider_error', 'empty_output'] as const).map(
      unavailableMessage,
    );
    expect(new Set(messages).size).toBe(4);
    for (const m of messages) {
      expect(m.length).toBeGreaterThan(20);
      // Every one of them has to say the answers survived, because they did.
      expect(m).toMatch(/answers are saved/);
    }
    expect(unavailableMessage(undefined)).toBe('');
  });

  it('gives each calibration reason its own sentence', () => {
    const messages = (['no_project', 'no_completed_run', 'nothing_to_show', 'no_access'] as const).map(
      calibrationMessage,
    );
    expect(new Set(messages).size).toBe(4);
    for (const m of messages) {
      expect(m.length).toBeGreaterThan(20);
    }
    expect(calibrationMessage(undefined)).toBe('');
  });

  it('never claims a plan upgrade would help', () => {
    // There is no licence entitlement and no env flag for this feature, so an
    // upgrade message would point at something that does not exist.
    const all = [
      ...(['no_project', 'not_configured', 'provider_error', 'empty_output'] as const).map(unavailableMessage),
      ...(['no_project', 'no_completed_run', 'nothing_to_show', 'no_access'] as const).map(calibrationMessage),
    ];
    for (const m of all) {
      expect(m.toLowerCase()).not.toMatch(/upgrade|plan|licen[cs]e/);
    }
  });
});

describe('shownDerived', () => {
  const stored = { summary: 'The confirmed one.' } as never;
  const pending = { summary: 'An unsaved rewrite.' } as never;

  it('prefers an unsaved regeneration over the stored summary', () => {
    // An accepted profile keeps what it was accepted with until the person
    // saves; the page has to show them the thing they are being asked about.
    expect(shownDerived({ derived: stored, pending_derived: pending } as never)?.summary)
      .toBe('An unsaved rewrite.');
  });

  it('falls back to the stored summary, and to nothing', () => {
    expect(shownDerived({ derived: stored } as never)?.summary).toBe('The confirmed one.');
    expect(shownDerived({} as never)).toBeUndefined();
    expect(shownDerived(null)).toBeUndefined();
    expect(shownDerived(undefined)).toBeUndefined();
  });
});
