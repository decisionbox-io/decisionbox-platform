'use client';

// The way out of the business view (#519).
//
// A plain form POST to /view-mode, not a fetch: it works without JavaScript,
// and the response is a full document request, so the next render already has
// the cleared cookie and the full dashboard paints once. The business shell
// carries one of these permanently — a reader is never stuck in a view that
// does not have what they came for, which is also what makes it acceptable
// that an org's only admin has to switch off to administer anything.

import type { CSSProperties } from 'react';
import { IconArrowRight } from '@tabler/icons-react';
import { useRole } from '@/lib/role';

export interface FullViewSwitchProps {
  /** Where to land in the full view. Defaults to its home. */
  to?: string;
  label?: string;
  /** `quiet` is the sidebar's always-on line; `primary` is a call to action. */
  variant?: 'quiet' | 'primary';
  /** Carried into the full view so it opens on the project being read. */
  projectId?: string | null;
  /**
   * Append the browser's current query string to [to] when the form is
   * submitted. Done then, not during render, because this is rendered on the
   * server too and `location` is not available there — reading it in render
   * would send markup that does not match what the client produces.
   */
  withCurrentQuery?: boolean;
}

export default function FullViewSwitch({
  to = '/',
  label = 'Switch to the full view',
  variant = 'quiet',
  projectId,
  withCurrentQuery = false,
}: FullViewSwitchProps) {
  // Only admins may open the full view (21 Dec 2026); everyone else stays in
  // the business view, so for them there is no switch at all. Hidden while the
  // role is still loading too, so a member never sees it appear and vanish.
  const { loading, isAdmin } = useRole();
  const quiet = variant === 'quiet';
  if (loading || !isAdmin) return null;
  const style: CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    width: '100%',
    padding: quiet ? '9px 10px' : '12px 18px',
    borderRadius: 'var(--dbx-radius)',
    border: quiet ? '1px solid var(--dbx-border-default)' : 'none',
    background: quiet ? 'transparent' : 'var(--dbx-accent)',
    color: quiet ? 'var(--dbx-text-secondary)' : 'var(--dbx-accent-text)',
    fontSize: quiet ? 13 : 14.5,
    fontWeight: 600,
    fontFamily: 'inherit',
    cursor: 'pointer',
  };

  return (
    <form
      method="post"
      action="/view-mode"
      style={{ width: '100%' }}
      onSubmit={(event) => {
        if (!withCurrentQuery || !window.location.search) return;
        const field = event.currentTarget.elements.namedItem('to');
        if (field instanceof HTMLInputElement && !field.value.includes('?')) {
          field.value = `${field.value}${window.location.search}`;
        }
      }}
    >
      <input type="hidden" name="mode" value="full" />
      <input type="hidden" name="to" value={to} />
      {projectId ? <input type="hidden" name="project" value={projectId} /> : null}
      <button type="submit" data-testid="b-full-view-switch" style={style}>
        <span>{label}</span>
        <IconArrowRight size={quiet ? 14 : 16} />
      </button>
    </form>
  );
}
