import { humanizeEnum, toolEventTitle, insightTypeLabel } from '@/lib/labels';

describe('humanizeEnum', () => {
  it('humanizes snake_case', () => expect(humanizeEnum('churn_risk')).toBe('Churn Risk'));
  it('humanizes SCREAMING_CASE', () => expect(humanizeEnum('HIGH_VALUE')).toBe('High Value'));
  it('humanizes kebab-case', () => expect(humanizeEnum('data-query')).toBe('Data Query'));
  it('humanizes camelCase', () => expect(humanizeEnum('analysisArea')).toBe('Analysis Area'));
  it('handles a single word', () => expect(humanizeEnum('high')).toBe('High'));
  it('is empty/nullish-safe', () => {
    expect(humanizeEnum('')).toBe('');
    expect(humanizeEnum(undefined)).toBe('');
    expect(humanizeEnum(null)).toBe('');
  });
});

describe('toolEventTitle', () => {
  it('maps known tools to friendly phrases', () => {
    expect(toolEventTitle('query_data')).toBe('Ran a query');
    expect(toolEventTitle('search_insights')).toBe('Reviewed insights & recommendations');
    expect(toolEventTitle('lookup_schema')).toBe('Inspected schema');
    expect(toolEventTitle('search_tables')).toBe('Searched tables');
  });
  it('humanizes an unknown tool rather than leaking the raw enum', () => {
    expect(toolEventTitle('some_new_tool')).toBe('Some New Tool');
  });
  it('is empty-safe', () => expect(toolEventTitle('')).toBe('Step'));
});

describe('insightTypeLabel', () => {
  it('maps insight / recommendation', () => {
    expect(insightTypeLabel('insight')).toBe('Insight');
    expect(insightTypeLabel('recommendation')).toBe('Recommendation');
  });
  it('falls back gracefully', () => {
    expect(insightTypeLabel('')).toBe('Insight');
    expect(insightTypeLabel('something_else')).toBe('Something Else');
  });
});
