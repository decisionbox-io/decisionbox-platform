'use client';

// The active project, and how to change it (#519).
//
// Mirrors the mobile client's sidebar project card and its switch sheet
// (`features/projects/widgets/project_switch_sheet.dart`): the project leads
// the navigation, because everything below it is scoped to this project, so
// switching lives there. Picking one is a cookie write and a state change —
// the shell already holds the project list, so there is nothing to re-fetch
// and nothing to reload.

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { IconChevronDown, IconCheck, IconPlus } from '@tabler/icons-react';
import { usePermissions } from '@/components/PermissionProvider';
import { businessRoutes } from '@/lib/business/routes';
import { useBusiness } from '@/components/business/BusinessProvider';
import { initials, label as toLabel } from '@/lib/business/format';
import { changeProject } from '@/lib/business/link-scope';

/** A project's initials on a tinted square, as the mobile ProjectAvatar draws. */
export function ProjectAvatar({ name, size = 38 }: { name: string; size?: number }) {
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: 'var(--dbx-radius)',
        background: 'var(--dbx-accent-soft)',
        color: 'var(--dbx-accent)',
        fontSize: Math.round(size * 0.36),
        fontWeight: 700,
        letterSpacing: '-0.2px',
      }}
    >
      {initials(name)}
    </span>
  );
}

/** "Retail · Grocery" — what kind of project this is, in one line. */
export function projectSubtitle(domain?: string, category?: string): string {
  return [domain ? toLabel(domain) : null, category ? toLabel(category) : null]
    .filter(Boolean)
    .join(' · ');
}

export default function ProjectSwitcher({ onSwitched }: { onSwitched?: () => void }) {
  const { project, projects, projectsLoading, selectProject } = useBusiness();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // A new project is set up from the business view (Can, 25 Dec), by those
  // who may create one.
  const { can, resolved } = usePermissions();
  const mayCreate = resolved && can('project.create', 'member') && can('project.edit', 'member');
  const subtitle = project ? projectSubtitle(project.domain, project.category) : '';

  return (
    <div style={{ position: 'relative' }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        data-testid="b-project-card"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={project ? [project.name, subtitle].filter(Boolean).join(' · ') : undefined}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          width: '100%',
          padding: '10px 12px',
          background: 'var(--dbx-surface)',
          border: '1px solid var(--dbx-border-strong)',
          borderRadius: 'var(--dbx-radius)',
          boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
          font: 'inherit',
          color: 'inherit',
          textAlign: 'left',
          cursor: 'pointer',
        }}
      >
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 14,
            fontWeight: 600,
            color: 'var(--dbx-text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {project?.name ?? (projectsLoading ? 'Loading…' : 'Choose a project')}
        </span>
        <IconChevronDown size={18} style={{ color: 'var(--dbx-text-tertiary)', flexShrink: 0 }} />
      </button>

      {open && (
        <>
          {/* A click anywhere else closes it, as tapping outside a sheet does. */}
          <button
            type="button"
            aria-label="Close project list"
            onClick={() => setOpen(false)}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 40,
              background: 'transparent',
              border: 'none',
              cursor: 'default',
            }}
          />
          <div
            role="listbox"
            data-testid="b-project-list"
            style={{
              position: 'absolute',
              zIndex: 41,
              top: 'calc(100% + 6px)',
              left: 0,
              right: 0,
              maxHeight: 320,
              overflowY: 'auto',
              padding: 6,
              background: 'var(--dbx-surface)',
              border: '1px solid var(--dbx-border-default)',
              borderRadius: 'var(--dbx-radius)',
              boxShadow: '0 8px 24px rgba(32, 39, 45, 0.12)',
            }}
          >
            {project && (
              <div data-testid="b-project-current" style={{ padding: '8px 10px 10px', borderBottom: '1px solid var(--dbx-border-default)', marginBottom: 6 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{project.name}</div>
                {subtitle && <div style={{ fontSize: 13, color: 'var(--dbx-text-tertiary)' }}>{subtitle}</div>}
              </div>
            )}
            {projects.length === 0 && (
              <p style={{ margin: 0, padding: 12, fontSize: 13, color: 'var(--dbx-text-tertiary)' }}>
                {projectsLoading ? 'Loading projects…' : 'No projects yet.'}
              </p>
            )}
            {projects.map((candidate) => {
              const active = candidate.id === project?.id;
              return (
                <button
                  key={candidate.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  data-testid={`b-project-option-${candidate.id}`}
                  onClick={() => {
                    changeProject(candidate.id, project?.id ?? null, selectProject, (to) =>
                      router.replace(to),
                    );
                    setOpen(false);
                    onSwitched?.();
                  }}
                  className="dbx-b-row"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    width: '100%',
                    padding: '9px 10px',
                    borderRadius: 'var(--dbx-radius)',
                    border: 'none',
                    background: active ? 'var(--dbx-surface-selected)' : 'transparent',
                    font: 'inherit',
                    color: 'inherit',
                    textAlign: 'left',
                    cursor: 'pointer',
                  }}
                >
                  <ProjectAvatar name={candidate.name} size={28} />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13.5,
                      fontWeight: active ? 700 : 500,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      color: 'var(--dbx-text-primary)',
                    }}
                  >
                    {candidate.name}
                  </span>
                  {active && <IconCheck size={15} style={{ color: 'var(--dbx-text-secondary)' }} />}
                </button>
              );
            })}
            {mayCreate && (
              <Link
                href={businessRoutes.newProject}
                data-testid="b-project-new"
                onClick={() => {
                  setOpen(false);
                  onSwitched?.();
                }}
                className="dbx-b-row"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  marginTop: 6,
                  padding: '9px 10px',
                  borderTop: '1px solid var(--dbx-border-default)',
                  fontSize: 13.5,
                  fontWeight: 600,
                  color: 'var(--dbx-link)',
                  textDecoration: 'none',
                }}
              >
                <IconPlus size={16} />
                New project
              </Link>
            )}
          </div>
        </>
      )}
    </div>
  );
}
