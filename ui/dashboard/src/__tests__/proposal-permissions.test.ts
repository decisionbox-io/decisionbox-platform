import { proposalPermission } from '@/lib/proposal-permissions';

// Each Ask proposal type is applied under the permission its change needs —
// the same mapping the API registers with the proposal's applier.
describe('proposalPermission', () => {
  it('maps each proposal type to the permission its change needs', () => {
    expect(proposalPermission('note')).toEqual(['knowledge.upload', 'member']);
    expect(proposalPermission('discovery_scope')).toEqual(['project.edit', 'member']);
    expect(proposalPermission('analysis_area')).toEqual(['playbook.edit', 'member']);
    expect(proposalPermission('analysis_area_edit')).toEqual(['playbook.edit', 'member']);
  });
  it('falls back to project.edit for a type it does not know', () => {
    expect(proposalPermission('something_new')).toEqual(['project.edit', 'member']);
  });
});
