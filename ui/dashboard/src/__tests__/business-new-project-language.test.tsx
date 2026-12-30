/**
 * @jest-environment jsdom
 */
// A new project's language is chosen with its name, before files or a data
// source (Can, 27 Dec 2026): the reader's own language when their profile
// states one, English otherwise.
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import NewProjectPage from '@/app/b/new-project/page';

const create = jest.fn();
const getProfile = jest.fn();

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/components/business/BusinessProvider', () => ({ useBusiness: () => ({ projects: [], reloadProjects: jest.fn() }) }));
jest.mock('@/components/PermissionProvider', () => ({ usePermissions: () => ({ resolved: true, can: () => true }) }));
jest.mock('@/components/business/setup/SetupFrame', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  stepLabels: () => [],
}));
jest.mock('@/lib/api', () => ({ api: { listWarehouseProviders: () => Promise.resolve([]), deleteProject: jest.fn() } }));
jest.mock('@/lib/business/project-setup-api', () => ({
  projectSources: (l: unknown[]) => l,
  projectSetupApi: { unfinished: () => Promise.resolve([]), get: jest.fn(), create: (...a: unknown[]) => create(...a) },
}));
jest.mock('@/lib/user-profile-api', () => ({
  ...jest.requireActual('@/lib/user-profile-api'),
  userProfileApi: { get: () => getProfile() },
}));

beforeEach(() => {
  jest.clearAllMocks();
  create.mockReturnValue(new Promise(() => {}));
});

it('starts in English and sends the language chosen with the name', async () => {
  getProfile.mockRejectedValue(new Error('no profile'));
  render(<NewProjectPage />);
  const select = screen.getByTestId('b-setup-language') as HTMLSelectElement;
  expect(select.value).toBe('English');
  fireEvent.change(select, { target: { value: 'Turkish' } });
  fireEvent.change(screen.getByTestId('b-setup-name'), { target: { value: 'Mağazalar' } });
  fireEvent.click(screen.getByTestId('b-setup-files-go'));
  expect(create).toHaveBeenCalledWith('Mağazalar', 'files', 'Turkish');
});

it('starts in the language the reader’s profile states', async () => {
  getProfile.mockResolvedValue({ stated: { language: 'German' } });
  render(<NewProjectPage />);
  await waitFor(() => expect((screen.getByTestId('b-setup-language') as HTMLSelectElement).value).toBe('German'));
  fireEvent.click(screen.getByTestId('b-setup-sources-go'));
  expect(create).toHaveBeenCalledWith('My first project', 'warehouse', 'German');
});
