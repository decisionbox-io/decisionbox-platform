/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import StepsPanel from '@/components/projects/StepsPanel';
import type { ToolEvent } from '@/lib/ask-api';

const events: ToolEvent[] = [{
  round: 1,
  name: 'query_data',
  args: { sql: 'SELECT count(*) FROM ds.users', purpose: 'count users' },
  output: { sql: 'SELECT count(*) FROM ds.users', row_count: 5, truncated: false, columns: ['c'], preview: [{ c: 5 }] },
}];

describe('StepsPanel', () => {
  it('hides the transcript by default behind a Show toggle', () => {
    render(<StepsPanel events={events} />);
    expect(screen.getByText('Show steps (1)')).toBeInTheDocument();
    // The transcript (and its query details) is not rendered while collapsed.
    expect(screen.queryByText('count users')).not.toBeInTheDocument();
  });

  it('reveals the transcript when toggled, and flips the label', () => {
    render(<StepsPanel events={events} />);
    fireEvent.click(screen.getByText('Show steps (1)'));
    expect(screen.getByText('Hide steps (1)')).toBeInTheDocument();
    expect(screen.getByText('count users')).toBeInTheDocument();
  });

  it('renders nothing for an empty transcript', () => {
    const { container } = render(<StepsPanel events={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
