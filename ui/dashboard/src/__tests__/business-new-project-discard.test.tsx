/**
 * @jest-environment jsdom
 */
// Someone who picked one way to start and changed their mind can throw the
// half-made project away from "How do you want to start?" (Can, 27 Dec 2026).
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewProjectPage from '@/app/b/new-project/page';
import type { ProjectSetup } from '@/lib/business/project-setup-api';

const deleteProject = jest.fn();
const unfinished = jest.fn();
const getSetup = jest.fn();
const reloadProjects = jest.fn();
let canDelete = true;
let canCreate = true;
let resolved = true;

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/business/BusinessProvider', () => ({ useBusiness: () => ({ projects: [], reloadProjects }) }));
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({
    resolved,
    can: (perm: string) => (perm === 'project.delete' ? canDelete : canCreate),
  }),
}));
jest.mock('@/components/business/setup/SetupFrame', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  stepLabels: () => [],
}));
jest.mock('@/lib/api', () => ({
  api: {
    listWarehouseProviders: () => Promise.resolve([]),
    deleteProject: (...a: unknown[]) => deleteProject(...a),
  },
}));
jest.mock('@/lib/user-profile-api', () => ({
  ...jest.requireActual('@/lib/user-profile-api'),
  userProfileApi: { get: () => Promise.reject(new Error('no profile')) },
}));
jest.mock('@/lib/business/project-setup-api', () => ({
  projectSources: (l: unknown[]) => l,
  projectSetupApi: { unfinished: () => unfinished(), get: (...a: unknown[]) => getSetup(...a), create: jest.fn() },
}));

const setup = (over: Partial<ProjectSetup>): ProjectSetup =>
  ({ project_id: 'p1', name: 'My first project', start: 'warehouse', step: 'data', status: 'waiting_for_data', ...over }) as ProjectSetup;

beforeEach(() => {
  jest.clearAllMocks();
  canDelete = true;
  canCreate = true;
  resolved = true;
  getSetup.mockResolvedValue(setup({}));
});

it('discards an unfinished project after asking, and drops it from the list', async () => {
  unfinished.mockResolvedValue([setup({})]);
  deleteProject.mockResolvedValue({ deleted: 'p1', secrets_skipped: false });
  render(<NewProjectPage />);

  fireEvent.click(await screen.findByTestId('b-setup-discard-p1'));
  expect(screen.getByText('Discard My first project (data source)?')).toBeInTheDocument();
  expect(deleteProject).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('b-setup-discard-yes-p1'));

  await waitFor(() => expect(screen.queryByTestId('b-setup-unfinished')).not.toBeInTheDocument());
  expect(deleteProject).toHaveBeenCalledWith('p1');
  expect(reloadProjects).toHaveBeenCalled();
  expect(screen.queryByTestId('b-setup-discard-notice')).not.toBeInTheDocument();
});

it('tells two drafts of the same name apart by how they started', async () => {
  unfinished.mockResolvedValue([setup({}), setup({ project_id: 'p2', start: 'files' })]);
  render(<NewProjectPage />);
  expect(await screen.findByText('(data source)')).toBeInTheDocument();
  expect(screen.getByText('(files)')).toBeInTheDocument();
});

it('does not delete a project that carried on setting up in another tab', async () => {
  unfinished.mockResolvedValue([setup({})]);
  getSetup.mockResolvedValue(setup({ status: 'running', step: 'playbook' }));
  render(<NewProjectPage />);
  fireEvent.click(await screen.findByTestId('b-setup-discard-p1'));
  fireEvent.click(screen.getByTestId('b-setup-discard-yes-p1'));
  expect(await screen.findByTestId('b-setup-start-error')).toHaveTextContent('carried on setting up');
  expect(deleteProject).not.toHaveBeenCalled();
});

it('says where credentials were left when the delete could not remove them', async () => {
  unfinished.mockResolvedValue([setup({})]);
  deleteProject.mockResolvedValue({ deleted: 'p1', secrets_skipped: true });
  render(<NewProjectPage />);
  fireEvent.click(await screen.findByTestId('b-setup-discard-p1'));
  fireEvent.click(screen.getByTestId('b-setup-discard-yes-p1'));
  expect(await screen.findByTestId('b-setup-discard-notice')).toHaveTextContent('could not be removed automatically');
});

it('shows a refusal to someone who may delete but not create projects', async () => {
  canCreate = false;
  unfinished.mockResolvedValue([setup({})]);
  deleteProject.mockRejectedValue(new Error('Not allowed.'));
  render(<NewProjectPage />);
  fireEvent.click(await screen.findByTestId('b-setup-discard-p1'));
  fireEvent.click(screen.getByTestId('b-setup-discard-yes-p1'));
  expect(await screen.findByTestId('b-setup-start-error')).toHaveTextContent('Not allowed.');
});

it('keeps it when they change their mind, and says why when it cannot be discarded', async () => {
  unfinished.mockResolvedValue([setup({})]);
  deleteProject.mockRejectedValue(new Error('Its tables are being read; try again in a minute.'));
  render(<NewProjectPage />);

  fireEvent.click(await screen.findByTestId('b-setup-discard-p1'));
  fireEvent.click(screen.getByText('Keep'));
  expect(screen.queryByText(/^Discard My first project/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByTestId('b-setup-discard-p1'));
  fireEvent.click(screen.getByTestId('b-setup-discard-yes-p1'));
  expect(await screen.findByTestId('b-setup-start-error')).toHaveTextContent('Its tables are being read');
  expect(screen.getByText('My first project')).toBeInTheDocument();
});

it('offers no discard for a setup at work, or to someone who may not delete projects', async () => {
  unfinished.mockResolvedValue([setup({ status: 'running', step: 'index' }), setup({ project_id: 'p2', name: 'Second' })]);
  canDelete = true;
  const { unmount } = render(<NewProjectPage />);
  expect(await screen.findByTestId('b-setup-discard-p2')).toBeInTheDocument();
  expect(screen.queryByTestId('b-setup-discard-p1')).not.toBeInTheDocument();
  unmount();

  canDelete = false;
  const second = render(<NewProjectPage />);
  expect(await screen.findByText('Second')).toBeInTheDocument();
  expect(screen.queryByTestId('b-setup-discard-p2')).not.toBeInTheDocument();
  second.unmount();

  // Before the reader's permissions are known, can() falls back to admin.
  canDelete = true;
  resolved = false;
  render(<NewProjectPage />);
  expect(await screen.findByText('Second')).toBeInTheDocument();
  expect(screen.queryByTestId('b-setup-discard-p2')).not.toBeInTheDocument();
});
