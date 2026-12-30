/**
 * @jest-environment jsdom
 */
// The Feed's executive summary card and the business view's video (Can,
// 23 Dec): the summary the Feed's server serves, shortened and never
// rewritten, with the run's video when there is one.
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { FeedSummaryCard, summaryExcerpt } from '@/components/business/home/FeedSummary';
import BusinessVideo from '@/components/business/BusinessVideo';
import type { FeedSummary } from '@/lib/business/feed-api';

let mockCaps: Record<string, boolean> = { 'video-summary': true };
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useFeatureEnabled: (key: string) => ({ enabled: Boolean(mockCaps[key]), loading: false }),
}));

// As the Feed's API serves it: the headline, deck and opening paragraph only.
const summary: FeedSummary = {
  discovery_id: 'd1',
  version: 4,
  generated_at: '2026-12-21T10:00:00Z',
  issue: { title: 'Weekly', date_label: '21 December 2026' },
  lead: {
    headline: 'Dips cost the south a <em>tenth</em> of its week',
    deck: 'Three cities lost footfall on the same days {{I:i1}}.',
    article: [{ text: 'Izmir lost the most, {{I:i1,i2}} four days in November.' }],
  },
};

const mockVideo = jest.fn();
jest.mock('@/lib/video-api', () => ({
  ...jest.requireActual('@/lib/video-api'),
  videoApi: {
    ...jest.requireActual('@/lib/video-api').videoApi,
    get: (...a: unknown[]) => mockVideo(...a),
  },
}));

beforeEach(() => {
  mockCaps = { 'video-summary': true };
  mockVideo.mockReset();
  mockVideo.mockResolvedValue({ status: 'ready', has_captions: true, language: 'English', language_code: 'en', duration_seconds: 142.9, created_at: '', completed_at: '2026-12-23T12:30:36Z' });
});

describe('the Feed\'s executive summary card', () => {
  it('shows the summary as written, shortened, and the way to the whole of it', () => {
    render(<FeedSummaryCard summary={summary} projectId="p1" />);
    const card = screen.getByTestId('b-feed-summary');
    expect(card).toHaveTextContent('Dips cost the south a tenth of its week');
    // When it was written: relative within a week, the full date on hover
    // (Eren, 25 Dec).
    const when = card.querySelector('time');
    expect(when).toHaveAttribute('dateTime', '2026-12-21T10:00:00Z');
    expect(when).toHaveAttribute('title', expect.stringContaining('21 December 2026'));
    const excerpt = screen.getByTestId('b-feed-summary-excerpt');
    expect(excerpt).toHaveTextContent('Three cities lost footfall on the same days. Izmir lost the most, four days in November.');
    expect(excerpt).not.toHaveTextContent('{{');
    // The whole card is the way to all of it (Eren, 25 Dec).
    expect(card).toHaveClass('dbx-b-feedlink');
    expect(card.querySelector('a.dbx-b-stretch')).toHaveAttribute('href', '/b/summaries/d1?version=4&p=p1');
    expect(card).not.toHaveTextContent('Read the full summary');
  });

  it('carries the run\'s video when it is ready', async () => {
    render(<FeedSummaryCard summary={summary} projectId="p1" />);
    const player = await screen.findByTestId('video-player');
    expect(mockVideo).toHaveBeenCalledWith('d1');
    expect(player).toHaveAttribute('src', expect.stringContaining('/api/v1/discoveries/d1/video/file?v='));
    expect(screen.getByText(/AI-generated: the presenter is an AI voice and avatar/)).toBeInTheDocument();
  });

  it('has no video where videos are off', () => {
    mockCaps = {};
    render(<FeedSummaryCard summary={summary} projectId="p1" />);
    expect(mockVideo).not.toHaveBeenCalled();
    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument();
  });

  it('keeps the summary\'s words: the excerpt only drops citation markers', () => {
    expect(summaryExcerpt(summary)).toBe('Three cities lost footfall on the same days. Izmir lost the most, four days in November.');
  });
});

describe('the business view\'s video', () => {
  it('on the summary\'s page: its length, a download, the player and the disclosure', async () => {
    render(<BusinessVideo discoveryId="d1" />);
    await screen.findByTestId('video-player');
    expect(screen.getByTestId('b-video')).toHaveTextContent('Video briefing · 2:22');
    expect(screen.getByTestId('b-video-download')).toHaveAttribute('href', expect.stringContaining('/api/v1/discoveries/d1/video/file?v='));
  });

  it('says it is being made, in the Feed too', async () => {
    mockVideo.mockResolvedValue({ status: 'building', has_captions: false, created_at: '' });
    render(<BusinessVideo discoveryId="d1" compact />);
    expect(await screen.findByTestId('b-video-making')).toBeInTheDocument();
  });

  it('gives the reason there is none on the summary\'s page, and says nothing in the Feed', async () => {
    mockVideo.mockResolvedValue({ status: 'skipped', reason: 'This run has no validated finding.', has_captions: false, created_at: '' });
    const full = render(<BusinessVideo discoveryId="d1" />);
    expect(await screen.findByText('This run has no validated finding.')).toBeInTheDocument();
    full.unmount();
    render(<BusinessVideo discoveryId="d1" compact />);
    await waitFor(() => expect(mockVideo).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('b-video')).not.toBeInTheDocument();
  });

  it('shows nothing for a run without a video', async () => {
    mockVideo.mockResolvedValue(null);
    render(<BusinessVideo discoveryId="d1" />);
    await waitFor(() => expect(mockVideo).toHaveBeenCalled());
    expect(screen.queryByTestId('b-video')).not.toBeInTheDocument();
  });
});
