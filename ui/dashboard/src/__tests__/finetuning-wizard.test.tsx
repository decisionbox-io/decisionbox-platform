/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import FineTuningWizardPage from '@/app/finetuning/new/page';

// Mock the next/navigation hooks the wizard uses.
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useParams: () => ({}),
  usePathname: () => '/finetuning/new',
}));

// Mock the role hook to grant admin.
jest.mock('@/lib/role', () => ({
  useRole: () => ({ isAdmin: true, loading: false }),
}));

// Mock the community API for project list.
jest.mock('@/lib/api', () => ({
  api: {
    listProjects: jest.fn().mockResolvedValue([
      { id: 'p1', name: 'Test project', domain: 'gaming' },
    ]),
    getProject: jest.fn(),
  },
}));

// Mock the AppShell so we don't pull in the entire layout chrome.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// Mock the fine-tuning API client.
jest.mock('@/lib/finetuning-api', () => {
  const actual = jest.requireActual('@/lib/finetuning-api');
  return {
    ...actual,
    listBaseModels: jest.fn().mockResolvedValue([
      { id: 'gemini-2.5-flash', display_name: 'Gemini 2.5 Flash', methods: ['supervised'] },
    ]),
    previewDataset: jest.fn().mockResolvedValue({
      content_hash: 'h_preview',
      stats: { sft_count: 10, dpo_count: 2, kto_count: 1, total_tokens: 1000 },
      held_out_count: 1,
      discoveries_scanned: 4,
      sample_examples: [],
    }),
    estimateJob: jest.fn().mockResolvedValue({
      provider: 'vertex',
      base_model: 'gemini-2.5-flash',
      epochs: 3,
      content_hash: 'h_estimate',
      stats: { sft_count: 10, dpo_count: 2, kto_count: 1, total_tokens: 1000 },
      approx_tokens: 100,
      approx_tokens_per_epoch: 100,
      approx_tokens_total: 300,
      sample_size: 1,
      discoveries_scanned: 4,
    }),
    createJob: jest.fn().mockResolvedValue({ id: 'new_job_1', status: 'queued' }),
    getProviderSchema: jest.fn().mockResolvedValue({
      provider: 'vertex',
      display_name: 'Vertex AI',
      fields: [
        { key: 'project_id', label: 'Project', required: true, type: 'string' },
        { key: 'gcs_bucket', label: 'Bucket', required: true, type: 'string' },
      ],
      auth_methods: [
        { id: 'adc', name: 'ADC', description: '', fields: [] },
      ],
    }),
  };
});

function mount() {
  return render(
    <MantineProvider>
      <FineTuningWizardPage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  mockPush.mockReset();
});

describe('Fine-tuning wizard', () => {
  it('starts on the Scope step with Back disabled', async () => {
    mount();
    expect(screen.getByTestId('step-scope-panel')).toBeInTheDocument();
    expect(screen.getByTestId('wizard-back')).toBeDisabled();
  });

  it('disables Next on Scope until a name and at least one project are set', async () => {
    mount();
    expect(screen.getByTestId('wizard-next')).toBeDisabled();
  });

  it('shows the section-nav with a + New job button', () => {
    mount();
    // The "+ New fine-tuning job" button surfaces on every fine-tuning
    // page via FineTuningTabs — present on the wizard page too so the
    // user can re-enter the wizard from a partial draft.
    expect(screen.getByTestId('new-job-button')).toBeInTheDocument();
  });

  it('renders the wizard heading and stepper on initial mount', () => {
    mount();
    expect(screen.getByRole('heading', { name: /new fine-tuning job/i })).toBeInTheDocument();
    expect(screen.getByTestId('wizard-stepper')).toBeInTheDocument();
    // Scope step is marked active on first render.
    expect(screen.getByTestId('step-scope')).toHaveAttribute('data-active', 'true');
  });
});
