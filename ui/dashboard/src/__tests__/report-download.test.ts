/**
 * @jest-environment jsdom
 */

/**
 * Taking a document out of a conversation (#519).
 *
 * It used to be a plain link to the download route. That is fine until
 * the server refuses — the document was deleted, or it belongs to
 * whoever made it, which is how `reports.ErrNotFound` reads to everybody
 * else — and then the browser leaves the app and shows
 * `{"error":"report not found"}` on a blank page. Can hit exactly that.
 *
 * So: ask first, save only what arrives, and hand a refusal back as
 * something the screen can say.
 */

import { downloadReport, reportFilename } from '@/lib/reports-api';

const HREF = '/api/v1/projects/p1/reports/rep-1/download/2';

function respond(status: number, body: unknown, blob = 'bytes') {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    blob: async () => new Blob([blob]),
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  global.URL.createObjectURL = jest.fn(() => 'blob:fake');
  global.URL.revokeObjectURL = jest.fn();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('taking a document from a conversation', () => {
  it('saves it under a name a person can read', async () => {
    respond(200, {});
    const clicked: string[] = [];
    const realClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) {
      clicked.push(this.download);
    };
    try {
      await downloadReport(HREF, reportFilename('Lane performance', 'pdf', 2));
      expect(clicked).toEqual(['Lane performance v2.pdf']);
    } finally {
      HTMLAnchorElement.prototype.click = realClick;
    }
  });

  it('says what the server said, rather than navigating to it', async () => {
    respond(404, { error: 'report not found' });
    await expect(downloadReport(HREF, 'x.pdf')).rejects.toThrow('report not found');
  });

  it('says something useful when the server said nothing', async () => {
    respond(404, {});
    await expect(downloadReport(HREF, 'x.pdf')).rejects.toThrow('no longer available');
    respond(500, {});
    await expect(downloadReport(HREF, 'x.pdf')).rejects.toThrow('(500)');
  });

  it('keeps a filename the filesystem will accept', () => {
    // A document is titled by a model, and a title can carry anything.
    expect(reportFilename('Q3: profit/loss *final*', 'xlsx', 1)).toBe('Q3- profit-loss -final- v1.xlsx');
    expect(reportFilename('   ', 'pdf', 3)).toBe('report v3.pdf');
  });
});
