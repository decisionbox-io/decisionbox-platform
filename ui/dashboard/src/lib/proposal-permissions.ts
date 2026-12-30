// proposalPermission is the permission the API checks before applying or
// discarding an Ask proposal of this type — the permission the change itself
// needs — and the role tier it falls back to on a deployment that does not
// enforce permissions. A type it does not know needs project.edit.
export function proposalPermission(type: string): [perm: string, fallbackRole: string] {
  switch (type) {
    case 'note':
      return ['knowledge.upload', 'member'];
    case 'analysis_area':
    case 'analysis_area_edit':
      return ['playbook.edit', 'member'];
    default:
      return ['project.edit', 'member'];
  }
}
