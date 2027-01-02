/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { EvalSideBySide } from '@/components/finetuning/EvalSideBySide';
import { Evaluation } from '@/lib/finetuning-api';

const ev: Evaluation = {
  id: 'ev_1',
  job_id: 'j_1',
  dataset_id: 'ds_1',
  held_out_count: 15,
  scored_count: 12,
  base_model: 'gemini-base',
  tuned_model: 'gemini-tuned',
  per_signal: [
    {
      signal_type: 'sft_exploration',
      sample_count: 8,
      base: { valid_sql: 0.4 },
      tuned: { valid_sql: 0.6 },
      tuned_wins: 5,
      base_wins: 2,
      ties: 1,
    },
    {
      signal_type: 'sft_analysis',
      sample_count: 4,
      base: { schema_valid: 0.7 },
      tuned: { schema_valid: 0.65 },
      tuned_wins: 1,
      base_wins: 2,
      ties: 1,
    },
  ],
  sample_pairs: [
    {
      prompt: 'Find churned users in March',
      base_output: 'SELECT * FROM users LIMIT 10',
      tuned_output: 'SELECT user_id FROM users WHERE churn_date >= "2026-03-01"',
      judge_note: 'tuned answer better',
    },
  ],
  created_at: new Date().toISOString(),
};

function mount(override?: Partial<Evaluation>) {
  return render(
    <MantineProvider>
      <EvalSideBySide ev={{ ...ev, ...override }} />
    </MantineProvider>,
  );
}

describe('EvalSideBySide', () => {
  it('renders the held-out example count', () => {
    mount();
    expect(screen.getByText(/Held-out metrics \(scored 12 of 15 examples\)/)).toBeInTheDocument();
  });

  it('renders one card per signal with friendly labels', () => {
    mount();
    expect(screen.getByTestId('per-signal-sft_exploration')).toBeInTheDocument();
    expect(screen.getByTestId('per-signal-sft_analysis')).toBeInTheDocument();
    expect(screen.getByText('Exploration (SQL)')).toBeInTheDocument();
    expect(screen.getByText('Analysis (JSON)')).toBeInTheDocument();
  });

  it('shows the signal-specific metric rows and Δ', () => {
    mount();
    // SQL signal renders Valid SQL row
    expect(screen.getByText('Valid SQL')).toBeInTheDocument();
    // Analysis signal renders JSON valid row
    expect(screen.getByText('JSON valid')).toBeInTheDocument();
    // Numeric formatting: base 0.400, tuned 0.600 with Δ +0.200
    expect(screen.getAllByText('0.400').length).toBeGreaterThan(0);
    expect(screen.getAllByText('0.600').length).toBeGreaterThan(0);
    expect(screen.getByText('+0.200')).toBeInTheDocument();
    // Analysis signal regression: base 0.700, tuned 0.650 with Δ -0.050
    expect(screen.getByText('-0.050')).toBeInTheDocument();
  });

  it('renders the win/loss/tie badge per signal', () => {
    mount();
    expect(screen.getByText(/tuned 5 \/ base 2 \/ ties 1/)).toBeInTheDocument();
    expect(screen.getByText(/tuned 1 \/ base 2 \/ ties 1/)).toBeInTheDocument();
  });

  it('renders sample-pair side-by-side panels with judge notes', () => {
    mount();
    expect(screen.getByTestId('eval-pair-0')).toBeInTheDocument();
    expect(screen.getByText('Find churned users in March')).toBeInTheDocument();
    expect(screen.getByText(/tuned answer better/)).toBeInTheDocument();
  });

  it('renders gracefully without sample pairs', () => {
    mount({ sample_pairs: [] });
    expect(screen.queryByTestId('eval-pair-0')).toBeNull();
    expect(screen.getByText(/Held-out metrics/)).toBeInTheDocument();
  });

  it('renders an empty-state when per_signal has no entries', () => {
    mount({ per_signal: [] });
    expect(screen.getByText('No per-signal metrics recorded.')).toBeInTheDocument();
  });

  it('renders the Ask signal with the LLM-judge Quality row', () => {
    mount({
      per_signal: [{
        signal_type: 'sft_ask',
        sample_count: 5,
        base: { quality: 0.5 },
        tuned: { quality: 0.85 },
        tuned_wins: 4, base_wins: 1, ties: 0,
      }],
    });
    expect(screen.getByText('Quality (LLM judge)')).toBeInTheDocument();
    expect(screen.getByText('Ask (free-form)')).toBeInTheDocument();
    // Old metrics must not appear — guards against a regression
    // that reintroduces the ROUGE-L / exact-match heuristic.
    expect(screen.queryByText('Exact match')).not.toBeInTheDocument();
    expect(screen.queryByText('ROUGE-L')).not.toBeInTheDocument();
  });
});
