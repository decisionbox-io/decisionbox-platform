import { sameLocation, usageLocation } from '@/lib/usage-location';

const P = '6a8f4e5c3ac07d0f268a2bc1';
const Q = '6a8f546a3ac07d0f268a40dd';
const none = new URLSearchParams();
const noBusiness = { tab: null, cookie: null };

describe('usageLocation (#539)', () => {
  it('reads the project and area from full-view paths', () => {
    expect(usageLocation(`/projects/${P}/ask`, none, noBusiness, null)).toEqual({ projectId: P, area: 'ask', refId: '' });
    expect(usageLocation(`/projects/${P}/insights`, none, noBusiness, null).area).toBe('insights');
    expect(usageLocation(`/projects/${P}/recommendations`, none, noBusiness, null).area).toBe('recommendations');
    expect(usageLocation(`/projects/${P}/reports`, none, noBusiness, null).area).toBe('reports');
    expect(usageLocation(`/projects/${P}/exec-summaries`, none, noBusiness, null)).toEqual({ projectId: P, area: 'summary', refId: '' });
    expect(usageLocation(`/projects/${P}/settings`, none, noBusiness, null)).toEqual({ projectId: P, area: 'other', refId: '' });
    expect(usageLocation(`/projects/${P}`, none, noBusiness, null).area).toBe('other');
  });

  it('counts one insight or recommendation under a run as that area', () => {
    expect(usageLocation(`/projects/${P}/discoveries/run-1/insights/i-1`, none, noBusiness, null)).toEqual({ projectId: P, area: 'insights', refId: '' });
    expect(usageLocation(`/projects/${P}/discoveries/run-1/recommendations/r-1`, none, noBusiness, null).area).toBe('recommendations');
  });

  it('names a summary only when one is on screen, never from the path', () => {
    const path = `/projects/${P}/discoveries/run-1/executive-summary`;
    // Loading, being written or failed: a summary page, but no summary read.
    expect(usageLocation(path, none, noBusiness, null)).toEqual({ projectId: P, area: 'summary', refId: '' });
    expect(usageLocation(path, none, noBusiness, 'run-1')).toEqual({ projectId: P, area: 'summary', refId: 'run-1' });
    // The run page itself is not a summary, whatever is declared.
    expect(usageLocation(`/projects/${P}/discoveries/run-1`, none, noBusiness, 'run-1').area).toBe('other');
    expect(usageLocation(`/projects/${P}/insights`, none, noBusiness, 'run-1').refId).toBe('');
  });

  it('business view: the Summaries screen counts the summary it shows', () => {
    const b = { tab: P, cookie: null };
    expect(usageLocation('/b/summaries', none, b, 'run-9')).toEqual({ projectId: P, area: 'summary', refId: 'run-9' });
    expect(usageLocation('/b/summaries/run-9', none, b, 'run-9').refId).toBe('run-9');
    expect(usageLocation('/b/summaries', none, b, null).refId).toBe('');
  });

  it("business view: this tab's project first, then ?p=, then the shared cookie", () => {
    expect(usageLocation('/b/threads', new URLSearchParams({ p: Q }), { tab: P, cookie: Q }, null).projectId).toBe(P);
    expect(usageLocation('/b/insights/abc', new URLSearchParams({ p: Q }), { tab: null, cookie: P }, null)).toEqual({ projectId: Q, area: 'insights', refId: '' });
    expect(usageLocation('/b/threads', none, { tab: null, cookie: P }, null)).toEqual({ projectId: P, area: 'ask', refId: '' });
    expect(usageLocation('/b', none, noBusiness, null)).toEqual({ projectId: '', area: 'other', refId: '' });
  });

  it('the open Ask side panel wins over the page under it, in its own project', () => {
    expect(usageLocation(`/projects/${P}/insights`, none, noBusiness, null, Q)).toEqual({ projectId: Q, area: 'ask', refId: '' });
    expect(usageLocation('/', none, noBusiness, null, P)).toEqual({ projectId: P, area: 'ask', refId: '' });
    expect(usageLocation(`/projects/${P}/insights`, none, noBusiness, null, null).area).toBe('insights');
  });

  it('pages outside a project carry none', () => {
    expect(usageLocation('/', none, { tab: P, cookie: P }, null)).toEqual({ projectId: '', area: 'other', refId: '' });
    expect(usageLocation('/settings/usage', none, noBusiness, null).projectId).toBe('');
    expect(usageLocation('/projects/new', none, noBusiness, null).projectId).toBe('');
  });

  it('never sends something that is not an id', () => {
    expect(usageLocation('/projects/a b/ask', none, noBusiness, null).projectId).toBe('');
    expect(usageLocation('/b/threads', new URLSearchParams({ p: '<x>' }), { tab: null, cookie: 'also bad!' }, null).projectId).toBe('');
    expect(usageLocation(`/projects/${P}/discoveries/x/executive-summary`, none, noBusiness, 'x'.repeat(65)).refId).toBe('');
  });

  it('sameLocation compares project, area and summary', () => {
    const a = usageLocation(`/projects/${P}/ask`, none, noBusiness, null);
    expect(sameLocation(a, usageLocation(`/projects/${P}/ask`, none, noBusiness, null))).toBe(true);
    expect(sameLocation(a, usageLocation(`/projects/${Q}/ask`, none, noBusiness, null))).toBe(false);
    expect(sameLocation(a, usageLocation(`/projects/${P}/insights`, none, noBusiness, null))).toBe(false);
  });
});
