/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import RolesAccessPage from '@/app/settings/roles/page';
import { PermissionInfo, Role } from '@/lib/rbac-api';

const catalog: PermissionInfo[] = [
  { key: 'project.view', group: 'Projects', label: 'View projects', description: 'Open projects.' },
  { key: 'ask.data_query', group: 'Ask', label: 'Query data in Ask', description: 'Run read-only queries.' },
  { key: 'reports.generate', group: 'Ask', label: 'Generate reports in Ask', description: 'Produce documents.', requires: ['ask.data_query'] },
  { key: 'playbook.edit', group: 'Playbooks', label: 'Change playbooks', description: 'Edit a playbook.' },
  { key: 'roles.manage', group: 'Administration', label: 'Manage roles', description: 'Change roles.' },
];
const defaults: Record<string, string[]> = {
  viewer: ['project.view', 'ask.data_query', 'reports.generate'],
  admin: catalog.map((p) => p.key),
};
let roles: Role[];

const getCatalog = jest.fn();
const listRoles = jest.fn();
const listSeenRoles = jest.fn();
const updateRole = jest.fn();
const createRole = jest.fn();
const deleteRole = jest.fn();

jest.mock('@/lib/rbac-api', () => ({
  rbacApi: {
    getCatalog: (...a: unknown[]) => getCatalog(...a),
    listRoles: (...a: unknown[]) => listRoles(...a),
    listSeenRoles: (...a: unknown[]) => listSeenRoles(...a),
    updateRole: (...a: unknown[]) => updateRole(...a),
    createRole: (...a: unknown[]) => createRole(...a),
    deleteRole: (...a: unknown[]) => deleteRole(...a),
  },
}));

let mayManage = true;
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ loading: false, can: () => mayManage }),
}));

jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('@mantine/notifications', () => ({ notifications: { show: jest.fn() } }));

function mount() {
  return render(<MantineProvider><RolesAccessPage /></MantineProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mayManage = true;
  roles = [
    { org_id: 'o', name: 'viewer', builtin: true, permissions: [...defaults.viewer] },
    { org_id: 'o', name: 'admin', builtin: true, permissions: [...defaults.admin] },
    { org_id: 'o', name: 'finance', builtin: false, permissions: ['project.view'] },
  ];
  getCatalog.mockResolvedValue({ permissions: catalog.map((p) => p.key), catalog, defaults });
  listRoles.mockImplementation(async () => roles);
  listSeenRoles.mockResolvedValue([]);
  updateRole.mockImplementation(async (name: string, body: { permissions: string[] }) => ({
    org_id: 'o', name, builtin: true, permissions: body.permissions,
  }));
});

const switchFor = (label: string) => screen.getByRole('switch', { name: label });

describe('Roles & access', () => {
  it('renders the selected role grouped by the catalog areas, with descriptions', async () => {
    mount();
    expect(await screen.findByRole('heading', { name: 'viewer' })).toBeInTheDocument();
    for (const area of ['Projects', 'Ask', 'Playbooks', 'Administration']) {
      expect(screen.getByRole('region', { name: area })).toBeInTheDocument();
    }
    expect(screen.getByText('Run read-only queries.')).toBeInTheDocument();
    expect(switchFor('Query data in Ask')).toBeChecked();
    expect(switchFor('Change playbooks')).not.toBeChecked();
  });

  it('stages a change and saves the whole grant set once', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });

    await user.click(switchFor('Change playbooks'));
    expect(screen.getByText('1 unsaved change to viewer')).toBeInTheDocument();
    expect(updateRole).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateRole).toHaveBeenCalledTimes(1));
    const [name, body] = updateRole.mock.calls[0];
    expect(name).toBe('viewer');
    expect([...body.permissions].sort()).toEqual([...defaults.viewer, 'playbook.edit'].sort());
    await waitFor(() => expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument());
  });

  it('discards staged changes', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(switchFor('Query data in Ask'));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(switchFor('Query data in Ask')).toBeChecked();
    expect(updateRole).not.toHaveBeenCalled();
  });

  it('warns when an action is held without the one it needs', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(switchFor('Query data in Ask'));
    expect(screen.getByText('Also needs Query data in Ask to work.')).toBeInTheDocument();
  });

  it('offers reset to defaults only on a changed built-in role', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument();

    await user.click(switchFor('Generate reports in Ask'));
    expect(screen.getByText('Changed from default')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(switchFor('Generate reports in Ask')).toBeChecked();
    expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument();
  });

  it('offers no reset while a save is in flight', async () => {
    const user = userEvent.setup();
    let finish: () => void = () => {};
    updateRole.mockImplementation((name: string, body: { permissions: string[] }) => new Promise((resolve) => {
      finish = () => resolve({ org_id: 'o', name, builtin: true, permissions: body.permissions });
    }));
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(switchFor('Generate reports in Ask'));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(screen.getByRole('button', { name: 'Reset to defaults' })).toBeDisabled();
    finish();
    await waitFor(() => expect(screen.queryByText(/unsaved change/)).not.toBeInTheDocument());
  });

  it('locks Manage roles on the admin role', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(screen.getByText('admin'));
    expect(switchFor('Manage roles')).toBeDisabled();
    expect(switchFor('Change playbooks')).toBeEnabled();
  });

  it('filters actions by name or description', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.type(screen.getByLabelText('Filter actions'), 'report');
    expect(screen.getByRole('switch', { name: 'Generate reports in Ask' })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'View projects' })).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText('Filter actions'));
    await user.type(screen.getByLabelText('Filter actions'), 'zzz');
    expect(screen.getByText(/No action matches/)).toBeInTheDocument();
  });

  it('compares roles side by side and opens one from its column', async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(screen.getByRole('tab', { name: 'Compare roles' }));
    const table = await screen.findByRole('table');
    expect(within(table).getByLabelText('finance can View projects')).toBeInTheDocument();
    expect(within(table).getByLabelText('finance cannot Change playbooks')).toBeInTheDocument();
    expect(within(table).getByLabelText('admin can Change playbooks')).toBeInTheDocument();

    await user.click(within(table).getByRole('button', { name: 'finance' }));
    expect(await screen.findByRole('heading', { name: 'finance' })).toBeInTheDocument();
  });

  it('creates a role starting from another role', async () => {
    const user = userEvent.setup();
    createRole.mockImplementation(async (body: { name: string; permissions: string[] }) => ({
      org_id: 'o', name: body.name, builtin: false, permissions: body.permissions,
    }));
    mount();
    await screen.findByRole('heading', { name: 'viewer' });
    await user.click(screen.getByRole('button', { name: 'New role' }));
    await user.type(await screen.findByLabelText(/Role name/), 'analyst');
    await user.click(screen.getByRole('textbox', { name: 'Start from' }));
    await user.click(await screen.findByRole('option', { name: 'viewer', hidden: true }));
    await user.click(screen.getByRole('button', { name: 'Create role' }));

    await waitFor(() => expect(createRole).toHaveBeenCalledTimes(1));
    expect(createRole.mock.calls[0][0]).toEqual(expect.objectContaining({
      name: 'analyst',
      permissions: defaults.viewer,
    }));
    expect(await screen.findByRole('heading', { name: 'analyst' })).toBeInTheDocument();
  });

  it('handles a role named like an object property', async () => {
    const user = userEvent.setup();
    roles.push({ org_id: 'o', name: 'constructor', builtin: false, permissions: ['project.view'] });
    roles.push({ org_id: 'o', name: '__proto__', builtin: false, permissions: [] });
    mount();
    expect(await screen.findByText('constructor')).toBeInTheDocument();
    await user.click(screen.getByText('__proto__'));
    await user.click(switchFor('View projects'));
    expect(screen.getByText('1 unsaved change to __proto__')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateRole).toHaveBeenCalledWith('__proto__', expect.objectContaining({ permissions: ['project.view'] })));
  });

  it('refuses without Manage roles', async () => {
    mayManage = false;
    mount();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(getCatalog).not.toHaveBeenCalled();
  });
});
