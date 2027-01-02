/**
 * @jest-environment jsdom
 */
// This body is what somebody reads before approving a change to the Playbook a
// discovery run executes. The destructive case — a merge — has to say what
// disappears in the thing being approved, not only in the title.
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import AnalysisAreaProposalBody, { diffLines, readAreaPayload } from '@/components/projects/AnalysisAreaProposalBody';
import { Proposal } from '@/lib/ask-api';

function proposal(payload: Record<string, unknown>, type = 'analysis_area'): Proposal {
  return {
    id: 'prop-1', project_id: 'p1', session_id: 's1', created_by: 'alice',
    type, title: 'Add analysis area', description: 'desc', payload,
    status: 'pending', expires_at: '', created_at: '', updated_at: '',
  } as Proposal;
}

const area = {
  id: 'stock-cover', name: 'Days of cover', description: 'Flags low cover.',
  keywords: ['stock', 'cover'], priority: 2,
  prompt: 'line one\nline two\n{{QUERY_RESULTS}}',
};

function wrap(ui: React.ReactNode) {
  return render(<MantineProvider>{ui}</MantineProvider>);
}

describe('AnalysisAreaProposalBody', () => {
  it('shows the area and its prompt on demand', () => {
    wrap(<AnalysisAreaProposalBody proposal={proposal({ pack_slug: 'acme', datasource_id: 'wh_sales', bucket: 'base', area })} />);
    expect(screen.getByText('stock-cover')).toBeInTheDocument();
    expect(screen.getByText('priority 2')).toBeInTheDocument();
    expect(screen.getByText('wh_sales')).toBeInTheDocument();
    // The prompt is kilobytes of briefing: behind a toggle, not in the card.
    expect(screen.queryByTestId('analysis-area-prompt')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('analysis-area-prompt-toggle'));
    expect(screen.getByTestId('analysis-area-prompt')).toHaveTextContent('{{QUERY_RESULTS}}');
  });

  it('shows what changed for a rewrite', () => {
    const before = { ...area, name: 'Cover', priority: 4, keywords: ['stock'], prompt: 'line one\nold line\n{{QUERY_RESULTS}}' };
    wrap(<AnalysisAreaProposalBody proposal={proposal({ pack_slug: 'acme', edit: true, area, before }, 'analysis_area_edit')} />);

    expect(screen.getByText('Cover')).toBeInTheDocument();
    expect(screen.getByText('Days of cover')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('analysis-area-prompt-toggle'));
    const prompt = screen.getByTestId('analysis-area-prompt');
    expect(prompt).toHaveTextContent('- old line');
    expect(prompt).toHaveTextContent('+ line two');
  });

  it('names every area a merge removes', () => {
    wrap(<AnalysisAreaProposalBody proposal={proposal({
      pack_slug: 'acme', edit: true, area, before: { ...area },
      removed: [{ id: 'aging', name: 'Aging stock' }, { id: 'returns', name: 'Returns' }],
    }, 'analysis_area_edit')} />);

    const removals = screen.getByTestId('analysis-area-removals');
    expect(removals).toHaveTextContent('removed from the Playbook');
    expect(removals).toHaveTextContent('Aging stock');
    expect(removals).toHaveTextContent('Returns');
  });

  it('renders nothing for a payload with no area', () => {
    const { container } = wrap(<AnalysisAreaProposalBody proposal={proposal({ pack_slug: 'acme' })} />);
    expect(container.querySelector('[data-testid="analysis-area-proposal-body"]')).toBeNull();
  });

  // A payload that has been persisted and re-read arrives with its nested
  // documents in the driver's ordered-pair shape, not as objects.
  it('reads a payload that came back through BSON', () => {
    const bsonShaped = {
      pack_slug: 'acme',
      area: [
        { Key: 'id', Value: 'stock-cover' },
        { Key: 'name', Value: 'Days of cover' },
        { Key: 'keywords', Value: ['stock', 'cover'] },
        { Key: 'priority', Value: 2 },
        { Key: 'prompt', Value: 'p {{QUERY_RESULTS}}' },
      ],
    };
    const got = readAreaPayload(proposal(bsonShaped));
    expect(got.area?.id).toBe('stock-cover');
    expect(got.area?.keywords).toEqual(['stock', 'cover']);

    wrap(<AnalysisAreaProposalBody proposal={proposal(bsonShaped)} />);
    expect(screen.getByText('stock-cover')).toBeInTheDocument();
  });
});

describe('diffLines', () => {
  it('marks only the lines that moved', () => {
    const got = diffLines('a\nb\nc', 'a\nB\nc');
    expect(got).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'B' },
      { kind: 'same', text: 'c' },
    ]);
  });

  it('handles an insertion without rewriting the rest', () => {
    const got = diffLines('a\nc', 'a\nb\nc');
    expect(got.filter(l => l.kind === 'same').map(l => l.text)).toEqual(['a', 'c']);
    expect(got.filter(l => l.kind === 'added').map(l => l.text)).toEqual(['b']);
    expect(got.filter(l => l.kind === 'removed')).toHaveLength(0);
  });

  it('identical text produces no changes', () => {
    expect(diffLines('a\nb', 'a\nb').every(l => l.kind === 'same')).toBe(true);
  });

  // An LCS table is quadratic and a prompt can be long. Past the cap the two
  // versions are shown whole rather than diffed from a truncated copy.
  it('falls back to whole versions past the line cap', () => {
    const long = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
    const got = diffLines(long, long, 5);
    expect(got.some(l => l.kind === 'same')).toBe(false);
    expect(got.filter(l => l.kind === 'removed')).toHaveLength(12);
    expect(got.filter(l => l.kind === 'added')).toHaveLength(12);
  });
});
