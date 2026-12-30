/**
 * @jest-environment jsdom
 */
// Search results on Findings (Eren, 25 Dec): "search result items should be
// the same with the default view items. The only difference should be an
// indicator for insight / recommendation ... and matching keyword highlight."
import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { InsightSearchResults } from '@/components/business/findings/InsightSearch';
import { searchTerms } from '@/components/business/findings/Highlight';
import type { BusinessFinding } from '@/lib/business/finding';

const scoring = { priority_tier: 'critical', severity_band: 'high', confidence_band: 'high', engine_version: 3 } as never;
const recent = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const loadedInsight: BusinessFinding = {
  id: 'i1', kind: 'insight', headline: 'Dip days lose transactions', description: 'On all 10 dip days, transactions fell.',
  analysisArea: 'sales', severity: 'high', actions: [], relatedInsightIds: [], scoring, observedAt: recent,
} as BusinessFinding;
const loadedRec: BusinessFinding = {
  id: 'r1', kind: 'recommendation', headline: 'Set up a dip-day alert', description: 'Flag any city-day below norm.',
  severity: 'other', priority: 1, actions: [], relatedInsightIds: ['i1'], scoring, observedAt: recent,
} as BusinessFinding;

let mockRead = new Set<string>();
jest.mock('@/lib/readState', () => ({ useReadSet: () => mockRead }));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({ insights: { findings: [loadedInsight] }, recommendations: { findings: [loadedRec] }, selectProject: jest.fn() }),
}));
const mockSearch = jest.fn();
const mockGetInsight = jest.fn();
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: { searchInsights: (...a: unknown[]) => mockSearch(...a), getStandaloneInsight: (...a: unknown[]) => mockGetInsight(...a) },
}));

// As the search serves them: a thin copy, without the ranking or the date.
const hits = [
  { id: 'i1', type: 'insight', name: 'Dip days lose transactions', description: 'On all 10 dip days, transactions fell.', severity: 'high', analysis_area: 'sales' },
  { id: 'r1', type: 'recommendation', name: 'Set up a dip-day alert', title: 'Set up a dip-day alert', description: 'Flag any city-day below norm.' },
  { id: 'i9', type: 'insight', name: 'An insight this page has not loaded', description: 'Older.', severity: 'medium', analysis_area: 'sales' },
];
const bot = { name: 'Revenue Desk', color: 'teal' as never, shape: 'round' as never };

beforeEach(() => {
  localStorage.clear();
  mockRead = new Set(['i1']);
  mockSearch.mockResolvedValue({ results: hits });
  // One the page has not loaded is read whole on its own.
  mockGetInsight.mockReset();
  mockGetInsight.mockResolvedValue({
    id: 'i9', name: 'An insight this page has not loaded', description: 'Older.', severity: 'medium', analysis_area: 'sales',
    discovered_at: recent, evidence_scoring: { priority_tier: 'high', severity_band: 'medium', confidence_band: 'medium', engine_version: 3 },
  });
});

describe('search results', () => {
  it('draws a hit as the list draws it: its ranking, date, bot and read dot', async () => {
    render(<InsightSearchResults projectId="p1" query="dip days" botOf={() => bot} />);
    await screen.findByTestId('b-finding-i1');
    // The view is remembered for the page as well as in storage.
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    const card = screen.getByTestId('b-finding-i1');
    // The loaded finding's pills, not the thin copy's "High *".
    expect(card).toHaveTextContent('Act now');
    expect(card).toHaveTextContent('Severity High');
    expect(card).not.toHaveTextContent('*');
    expect(card.querySelector('time')).toHaveTextContent('3 hours ago');
    expect(within(card).getByTestId('b-fbot')).toHaveTextContent('Revenue Desk');
    expect(within(card).queryByLabelText('Unread')).toBeNull();
    expect(within(screen.getByTestId('b-finding-r1')).getByLabelText('Unread')).toBeInTheDocument();
    // One the page has not loaded is read whole, and looks as the others do.
    const older = screen.getByTestId('b-finding-i9');
    expect(older).toHaveTextContent('An insight this page has not loaded');
    expect(older).toHaveTextContent('Severity Medium');
    expect(older).not.toHaveTextContent('*');
    expect(older.querySelector('time')).toHaveTextContent('3 hours ago');
    expect(mockGetInsight).toHaveBeenCalledWith('p1', 'i9');
    expect(mockGetInsight).toHaveBeenCalledTimes(1);
  });

  it('falls back to the search\'s own copy if a finding cannot be read whole', async () => {
    mockGetInsight.mockRejectedValue(new Error('gone'));
    render(<InsightSearchResults projectId="p1" query="dip days" botOf={() => bot} />);
    expect(await screen.findByTestId('b-finding-i9')).toHaveTextContent('An insight this page has not loaded');
  });

  it('is one table on List, with a header for both kinds', async () => {
    render(<InsightSearchResults projectId="p1" query="dip days" botOf={() => bot} />);
    await screen.findByTestId('b-finding-i1');
    fireEvent.click(screen.getByRole('radio', { name: 'List' }));
    const results = screen.getByTestId('b-insights-search-results');
    expect(within(results).getAllByTestId('b-findings-head')).toHaveLength(1);
    expect(within(results).getByTestId('b-findings-head')).toHaveTextContent('Finding');
    const row = screen.getByTestId('b-finding-r1');
    expect(row).toHaveAttribute('data-layout', 'mixed');
    expect(within(row).getByTestId('b-fbot')).toHaveTextContent('Revenue Desk');
    expect(row.querySelector('.dbx-b-fcell-found time')).toHaveTextContent('3 hours ago');
  });

  it('says which are insights and which recommendations, on cards and rows', async () => {
    // Eren, 25 Dec: "we need an indicator to show if an item is
    // recommendation or insight".
    render(<InsightSearchResults projectId="p1" query="dip days" botOf={() => bot} />);
    await screen.findByTestId('b-finding-i1');
    // The view is remembered for the page as well as in storage.
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    const card = screen.getByTestId('b-finding-i1');
    expect(within(card).getByTestId('b-fkind')).toHaveTextContent('Insight');
    expect(within(screen.getByTestId('b-finding-r1')).getByTestId('b-fkind')).toHaveTextContent('Recommendation');
    fireEvent.click(screen.getByRole('radio', { name: 'List' }));
    expect(within(screen.getByTestId('b-finding-i1')).getByTestId('b-fkind')).toHaveTextContent('Insight');
    expect(within(screen.getByTestId('b-finding-r1')).getByTestId('b-fkind')).toHaveTextContent('Recommendation');
  });

  it('marks the searched words in a result\'s title and text, never changing them', async () => {
    // Eren, 25 Dec: "highlight the matched words in content (i.e. light
    // yellow background)".
    render(<InsightSearchResults projectId="p1" query="dip days" botOf={() => bot} />);
    await screen.findByTestId('b-finding-i1');
    // The view is remembered for the page as well as in storage.
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
    const card = screen.getByTestId('b-finding-i1');
    const marks = [...card.querySelectorAll('mark.dbx-b-mark')].map((m) => m.textContent);
    expect(marks).toEqual(['Dip', 'days', 'dip', 'days']);
    // The words are the finding's own, as written.
    expect(within(card).getByRole('heading')).toHaveTextContent('Dip days lose transactions');
    expect(card).toHaveTextContent('On all 10 dip days, transactions fell.');
    fireEvent.click(screen.getByRole('radio', { name: 'List' }));
    expect([...screen.getByTestId('b-finding-r1').querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['dip']);
  });
});

describe('searchTerms', () => {
  it('keeps words of three letters or more, numbers and acronyms', () => {
    expect(searchTerms('dip days in Q4 for AI, of course')).toEqual(['dip', 'days', 'q4', 'for', 'ai', 'course']);
    expect(searchTerms('  ')).toEqual([]);
  });
});
