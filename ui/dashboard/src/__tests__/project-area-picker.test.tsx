/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import ProjectPage from '@/app/projects/[id]/page';

// The area picker (behind "Advanced" beside Start learning session) on this overlay (platform #573). It used to
// list the DOMAIN PACK's areas, which seed a project's playbook once at
// creation and then know nothing about it: a custom area added afterwards was
// missing, and an area switched off was still offered. It reads the project's
// own playbook now.
//
// The second case here is the one specific to this overlay. The areas lookup
// is keyed on the project's STATE, not its domain and category, because pack
// generation sets those well before there is a playbook to read — AcceptPack
// writes the prompts as it flips the project to ready. Keyed on
// domain/category, accepting a draft never re-ran the lookup.

jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'p1' }) }));
jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) => (
    <div>{actions}{children}</div>
  ),
}));
jest.mock('@/components/SchemaIndexPanel', () => ({ SchemaIndexPanel: () => null }));
jest.mock('@/components/projects/UpcomingInvestigation', () => ({ UpcomingInvestigation: () => null }));
jest.mock('@/components/common/RunErrorIndicator', () => ({ RunErrorIndicator: () => null }));
jest.mock('@/components/common/UIComponents', () => ({ DatasourceBadge: () => null }));

// The pack-gen panel drives the transition this suite is about: it hands the
// page a fresh project when the user accepts the draft. A button stands in for
// the whole lifecycle panel so the test can fire that one callback.
const acceptedProject = { id: 'p1', name: 'Acme', domain: 'retail', category: 'ecommerce', state: 'ready' };
jest.mock('@/components/projects/PackGenStatusPanel', () => ({
  __esModule: true,
  default: ({ onProjectChanged }: { onProjectChanged: (p: unknown) => void }) => (
    <button onClick={() => onProjectChanged(acceptedProject)}>accept-pack</button>
  ),
}));

const getProject = jest.fn();
const getPrompts = jest.fn();
const listDiscoveries = jest.fn();
const getProjectStatus = jest.fn();
const listProjectQuestions = jest.fn();
const listRunSteps = jest.fn();
const getDebugLogs = jest.fn();
const triggerDiscovery = jest.fn();
const packGenGetProject = jest.fn();

jest.mock('@/lib/api', () => {
  const actual = jest.requireActual('@/lib/api');
  return {
    ...actual,
    api: {
      getProject: (...a: unknown[]) => getProject(...a),
      getPrompts: (...a: unknown[]) => getPrompts(...a),
      listDiscoveries: (...a: unknown[]) => listDiscoveries(...a),
      getProjectStatus: (...a: unknown[]) => getProjectStatus(...a),
      listProjectQuestions: (...a: unknown[]) => listProjectQuestions(...a),
      listRunSteps: (...a: unknown[]) => listRunSteps(...a),
      getDebugLogs: (...a: unknown[]) => getDebugLogs(...a),
      triggerDiscovery: (...a: unknown[]) => triggerDiscovery(...a),
      getRun: jest.fn(),
      cancelRun: jest.fn(),
      pauseRun: jest.fn(),
      resumeRun: jest.fn(),
      discardRun: jest.fn(),
    },
  };
});

jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return {
    ...actual,
    packGenApi: { getProject: (...a: unknown[]) => packGenGetProject(...a) },
  };
});

const area = (name: string, enabled: boolean, priority: number) => ({
  name, description: '', keywords: [], prompt: '',
  is_base: false, is_custom: true, priority, enabled,
});

function renderPage() {
  return render(<MantineProvider><ProjectPage /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  getProjectStatus.mockResolvedValue({ project_id: 'p1' });
  listDiscoveries.mockResolvedValue([]);
  listProjectQuestions.mockResolvedValue([]);
  listRunSteps.mockResolvedValue([]);
  getDebugLogs.mockResolvedValue([]);
});

it('offers the project playbook areas a run can execute, not the domain pack list', async () => {
  const user = userEvent.setup();
  packGenGetProject.mockResolvedValue({ id: 'p1', name: 'Acme', domain: 'retail', category: 'ecommerce', state: 'ready' });
  getPrompts.mockResolvedValue({
    analysis_areas: {
      cart_abandonment: area('Cart Abandonment', true, 1),
      levels: area('Level Difficulty', false, 2),
    },
  });

  renderPage();
  await waitFor(() => expect(screen.getByRole('button', { name: /Start learning session/ })).toBeInTheDocument());
  await user.click(screen.getByRole('button', { name: 'Advanced' }));

  await waitFor(() => expect(screen.getByLabelText('Cart Abandonment')).toBeInTheDocument());
  expect(screen.queryByLabelText('Level Difficulty')).not.toBeInTheDocument();
  expect(getPrompts).toHaveBeenCalledWith('p1');
});

it('re-reads the areas when an accepted pack flips the project to ready', async () => {
  const user = userEvent.setup();
  // Mid-generation the project already carries domain and category — that is
  // what made them the wrong thing to key the lookup on — but has no playbook
  // yet, so the first read answers nothing.
  packGenGetProject.mockResolvedValue({
    id: 'p1', name: 'Acme', domain: 'retail', category: 'ecommerce', state: 'pack_generation_done',
  });
  getPrompts.mockResolvedValue({ analysis_areas: {} });

  renderPage();
  await waitFor(() => expect(screen.getByText('accept-pack')).toBeInTheDocument());

  // AcceptPack writes the generated pack's areas onto the project and flips it
  // to ready, which is the transition that has to re-read them.
  getPrompts.mockResolvedValue({ analysis_areas: { returns: area('Returns', true, 1) } });
  await user.click(screen.getByText('accept-pack'));

  await waitFor(() => expect(screen.getByRole('button', { name: /Start learning session/ })).toBeInTheDocument());
  await user.click(screen.getByRole('button', { name: 'Advanced' }));

  await waitFor(() => expect(screen.getByLabelText('Returns')).toBeInTheDocument());
});

it('starts a learning session over every area with one click', async () => {
  const user = userEvent.setup();
  packGenGetProject.mockResolvedValue({ id: 'p1', name: 'Acme', domain: 'retail', category: 'ecommerce', state: 'ready' });
  getPrompts.mockResolvedValue({ analysis_areas: { returns: area('Returns', true, 1) } });
  triggerDiscovery.mockResolvedValue({ run_id: 'r1' });

  renderPage();
  const start = await screen.findByRole('button', { name: /Start learning session/ });
  // The step settings and the area list are not on screen until Advanced opens.
  expect(screen.queryByText('Exploration steps')).not.toBeInTheDocument();
  await user.click(start);

  await waitFor(() => expect(triggerDiscovery).toHaveBeenCalledWith('p1', undefined));
});
