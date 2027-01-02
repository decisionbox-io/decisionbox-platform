/**
 * @jest-environment jsdom
 */

/**
 * What the Ask client throws when the server refuses (#519).
 *
 * The caller that matters is `resumeActiveTurn`: a remembered turn whose
 * read comes back 404 is not this reader's to resume, and rendering its
 * cached question anyway puts one reader's words on another reader's
 * screen. That decision is made from `error.status` — so the status has
 * to survive the client, and a test that constructs the error itself
 * proves nothing about whether it does.
 */

import { askApi } from '@/lib/ask-api';

const PROJECT = '6a8f4e5c3ac07d0f268a2bc1';

function respondWith(status: number, body: unknown) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as typeof fetch;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a refusal from the Ask client', () => {
  it('carries the status, with the server’s own message', async () => {
    respondWith(404, { error: 'turn not found' });
    await expect(askApi.getTurn(PROJECT, 't1')).rejects.toMatchObject({
      status: 404,
      message: 'turn not found',
    });
  });

  it('carries the server\'s reason code, so a used-up seat allowance is told apart', async () => {
    // The real client, not a hand-made error: the Ask screen shows the
    // allowance sentence only when this code reaches it.
    respondWith(429, { error: 'You have used your Ask allowance for now.', code: 'seat_limit_reached' });
    await expect(askApi.getTurn(PROJECT, 't1')).rejects.toMatchObject({
      status: 429,
      code: 'seat_limit_reached',
      message: 'You have used your Ask allowance for now.',
    });
  });

  it('carries the reason code on a question that was refused, too', async () => {
    respondWith(429, { error: 'You have used your Ask allowance for now.', code: 'seat_limit_reached' });
    await expect(askApi.ask(PROJECT, { question: 'How did sales do?' } as Parameters<typeof askApi.ask>[1])).rejects.toMatchObject({
      status: 429,
      code: 'seat_limit_reached',
    });
  });

  it('carries it when the server sends no message at all', async () => {
    respondWith(403, {});
    await expect(askApi.getTurn(PROJECT, 't1')).rejects.toMatchObject({
      status: 403,
      message: 'API error: 403',
    });
  });

  it('is not raised for a reply the server did send', async () => {
    respondWith(200, { data: { terminal: true, status: 'completed', answer: 'Here.' } });
    await expect(askApi.getTurn(PROJECT, 't1')).resolves.toMatchObject({ answer: 'Here.' });
  });

  it('says so, without a status, when the request never got out', async () => {
    // A transport failure is not a refusal: resume retries it rather than
    // dropping a turn that may well still be running.
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    const err = await askApi.getTurn(PROJECT, 't1').catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBeUndefined();
    expect(String(err)).toContain('Cannot connect');
  });
});
