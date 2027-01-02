/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import ToolEventTranscript from '@/components/projects/ToolEventTranscript';
import type { ToolEvent } from '@/lib/ask-api';

describe('ToolEventTranscript', () => {
  // The block holds whatever the targeted datasource accepts. A GA4
  // datasource is queried with a JSON report request, and labelling that
  // "SQL" told the user something plainly untrue about what had just run —
  // the same mislabelling the routing prompt carried before it was split on
  // query language. "Query" is true of every source.
  it('labels the query block "Query", never "SQL"', () => {
    const events: ToolEvent[] = [{
      round: 1,
      name: 'query_data',
      args: {
        datasource_id: 'wh_ga4',
        sql: '{"date_ranges":[{"start_date":"90daysAgo","end_date":"today"}],"dimensions":["deviceCategory"],"metrics":["sessions"]}',
        purpose: 'sessions by device',
      },
      output: {
        sql: '{"date_ranges":[{"start_date":"90daysAgo","end_date":"today"}],"dimensions":["deviceCategory"],"metrics":["sessions"]}',
        row_count: 3, truncated: false, columns: ['deviceCategory', 'sessions'],
        preview: [{ deviceCategory: 'mobile', sessions: 1385 }],
      },
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('Query')).toBeInTheDocument();
    expect(screen.queryByText('SQL')).not.toBeInTheDocument();
  });

  it('renders a query event with SQL, row count, truncation note and preview', () => {
    const events: ToolEvent[] = [{
      round: 1,
      name: 'query_data',
      args: { sql: 'SELECT count(*) FROM ds.users', purpose: 'count users' },
      output: {
        sql: 'SELECT count(*) FROM ds.users',
        row_count: 1234,
        truncated: true,
        columns: ['c'],
        preview: [{ c: 1234 }],
        note: 'Showing the first 1 of 1234 rows.',
      },
      latency_ms: 420,
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('count users')).toBeInTheDocument(); // purpose hint
    expect(screen.getByText('SELECT count(*) FROM ds.users')).toBeInTheDocument();
    // Row count is comma-formatted and lives in the collapsed Results summary.
    expect(screen.getByText(/Results · 1,234 rows/)).toBeInTheDocument();
    expect(screen.getByText(/Showing the first 1 of 1234 rows/)).toBeInTheDocument();
    // Results are collapsed by default — the table lives inside a <details>.
    const resultsSummary = screen.getByText(/Results · 1,234 rows/).closest('details');
    expect(resultsSummary).not.toBeNull();
  });

  it('renders a failed query as an error, not a result', () => {
    const events: ToolEvent[] = [{ round: 1, name: 'query_data', args: { sql: 'SELECT 1' }, error: 'table not found' }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('table not found')).toBeInTheDocument();
  });

  it('renders a schema lookup with the inspected tables', () => {
    const events: ToolEvent[] = [{
      round: 1, name: 'lookup_schema',
      args: { tables: ['ds.users'] },
      output: { tables: [{ table: 'ds.users' }], not_found: ['ds.ghost'] },
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('ds.users')).toBeInTheDocument();
    expect(screen.getByText(/Not found: ds.ghost/)).toBeInTheDocument();
  });

  it('renders a table search with its query and hits', () => {
    const events: ToolEvent[] = [{
      round: 1, name: 'search_tables',
      args: { query: 'active users' },
      output: [{ table: 'ds.users' }, { table: 'ds.sessions' }],
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText(/active users/)).toBeInTheDocument();
    expect(screen.getByText('ds.sessions')).toBeInTheDocument();
  });

  it('renders search_insights with friendly labels, not raw enums', () => {
    const events: ToolEvent[] = [{
      round: 2, name: 'search_insights',
      args: { query: 'key risks' },
      output: [
        { id: 'i1', type: 'insight', name: 'Churn spike', description: 'Q3 churn up', severity: 'high', analysis_area: 'churn_risk', score: 0.9 },
        { id: 'r1', type: 'recommendation', name: 'Launch winback', severity: 'medium', analysis_area: 'retention', score: 0.7 },
      ],
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText(/Reviewed insights/)).toBeInTheDocument();
    // The raw tool name must never reach the customer.
    expect(screen.queryByText('search_insights')).not.toBeInTheDocument();
    expect(screen.getByText('Insight')).toBeInTheDocument();
    expect(screen.getByText('Recommendation')).toBeInTheDocument();
    expect(screen.getByText('Churn spike')).toBeInTheDocument();
    expect(screen.getByText('Churn Risk')).toBeInTheDocument(); // humanized analysis_area
    expect(screen.getByText('High')).toBeInTheDocument(); // humanized severity
  });

  it('renders search_insights when output is wrapped as { hits: [...] } (in-API loop shape)', () => {
    const events: ToolEvent[] = [{
      round: 1, name: 'search_insights',
      args: { query: 'risks' },
      output: { hits: [{ id: 'i1', type: 'insight', name: 'Churn spike', severity: 'high' }] },
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('Churn spike')).toBeInTheDocument();
    expect(screen.queryByText(/No matching insights/)).not.toBeInTheDocument();
  });

  it('renders a rendered chart with its type and source step', () => {
    const events: ToolEvent[] = [{
      round: 3,
      name: 'render_chart',
      args: { source_step_id: 'q1', type: 'scatter' },
      output: { type: 'scatter', title: 'Spend vs invoices', source_step_id: 'q1' },
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText(/Generated scatter chart · source q1/)).toBeInTheDocument();
  });

  // A rejected spec is often the one with no type: `output` is set only on
  // success, and a spec malformed enough to be refused may have omitted it.
  it('names an untyped chart once, not "chart chart"', () => {
    const events: ToolEvent[] = [{
      round: 3,
      name: 'render_chart',
      args: {},
      error: 'chart rejected [shape: data]: this chart type requires non-empty data',
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.queryByText(/chart chart/)).not.toBeInTheDocument();
    expect(screen.getByText(/chart rejected \[shape: data\]/)).toBeInTheDocument();
  });

  it('does not claim a rejected chart was generated', () => {
    const events: ToolEvent[] = [{
      round: 3,
      name: 'render_chart',
      args: { source_step_id: 'q1', type: 'bar' },
      error: 'chart rejected [caps: caption]: "caption" exceeds the 120-character label limit',
    }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText(/Rejected bar chart · source q1/)).toBeInTheDocument();
    expect(screen.queryByText(/Generated/)).not.toBeInTheDocument();
  });

  it('renders an unknown tool with a humanized title, not the raw enum', () => {
    const events: ToolEvent[] = [{ round: 1, name: 'some_new_tool' }];
    render(<ToolEventTranscript events={events} />);
    expect(screen.getByText('Some New Tool')).toBeInTheDocument();
    expect(screen.queryByText('some_new_tool')).not.toBeInTheDocument();
  });

  it('renders nothing for an empty transcript', () => {
    const { container } = render(<ToolEventTranscript events={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
