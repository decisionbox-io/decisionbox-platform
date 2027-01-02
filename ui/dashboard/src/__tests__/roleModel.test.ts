import {
  changedCount, differsFromDefault, filterGroups, groupCatalog, isLocked, missingRequirements, sameSet,
} from '@/components/roles/roleModel';
import { PermissionInfo, Role } from '@/lib/rbac-api';

const catalog: PermissionInfo[] = [
  { key: 'project.view', group: 'Projects', label: 'View projects', description: 'Open projects.' },
  { key: 'ask.data_query', group: 'Ask', label: 'Query data in Ask', description: 'Run read-only queries.' },
  { key: 'project.edit', group: 'Projects', label: 'Edit projects', description: 'Change settings.' },
  { key: 'reports.generate', group: 'Ask', label: 'Generate reports', description: 'Documents.', requires: ['ask.data_query'] },
];

describe('roleModel', () => {
  it('groups by area in catalog order', () => {
    const g = groupCatalog(catalog);
    expect(g.map((x) => x.group)).toEqual(['Projects', 'Ask']);
    expect(g[0].items.map((p) => p.key)).toEqual(['project.view', 'project.edit']);
  });

  it('filters on label, description, area and key, dropping empty areas', () => {
    const g = groupCatalog(catalog);
    expect(filterGroups(g, 'documents').map((x) => x.group)).toEqual(['Ask']);
    expect(filterGroups(g, 'PROJECTS')[0].items).toHaveLength(2);
    expect(filterGroups(g, 'data_query')[0].items.map((p) => p.key)).toEqual(['ask.data_query']);
    expect(filterGroups(g, '  ')).toBe(g);
    expect(filterGroups(g, 'nothing-matches')).toEqual([]);
  });

  it('compares grant sets', () => {
    expect(sameSet(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameSet(['a'], ['a', 'b'])).toBe(false);
    expect(changedCount(['project.view'], ['project.view', 'project.edit'], catalog)).toBe(1);
    // A key outside the catalog is not an action and is not counted.
    expect(changedCount(['legacy.thing'], [], catalog)).toBe(0);
  });

  it('flags a built-in role whose grants are not its defaults', () => {
    const viewer: Role = { org_id: 'o', name: 'viewer', builtin: true, permissions: [] };
    const custom: Role = { org_id: 'o', name: 'x', builtin: false, permissions: [] };
    const defaults = { viewer: ['project.view'] };
    expect(differsFromDefault(viewer, ['project.view'], defaults)).toBe(false);
    expect(differsFromDefault(viewer, [], defaults)).toBe(true);
    expect(differsFromDefault(custom, [], defaults)).toBe(false);
  });

  it('locks Manage roles on admin and owner only', () => {
    expect(isLocked('admin', 'roles.manage')).toBe(true);
    expect(isLocked('owner', 'roles.manage')).toBe(true);
    expect(isLocked('member', 'roles.manage')).toBe(false);
    expect(isLocked('admin', 'project.edit')).toBe(false);
  });

  it('names what a held action still needs', () => {
    expect(missingRequirements(['reports.generate'], catalog)['reports.generate'].map((p) => p.key)).toEqual(['ask.data_query']);
    expect(missingRequirements(['reports.generate', 'ask.data_query'], catalog)).toEqual({});
    expect(missingRequirements([], catalog)).toEqual({});
  });
});
