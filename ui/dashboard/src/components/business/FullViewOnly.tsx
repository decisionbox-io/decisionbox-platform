'use client';

// What a business-mode reader sees when they ask for a page the business view
// does not serve — a link from a colleague, an email, an old bookmark (#519).
//
// Never a 404 and never a dead end: it names the page, says in one line why it
// is not here, and offers one click into the full view at exactly that path.
// Rendered in two places, by design — the business view's own
// /b/needs-full-view screen, and the full view's shell when the middleware is
// not the gate (see components/layout/AppShell.tsx).

import FullViewSwitch from '@/components/business/FullViewSwitch';
import { safeInternalPath } from '@/lib/business/routes';
import { useRole } from '@/lib/role';

/**
 * [path] is the full-view path that was asked for. It arrives from a query
 * parameter, so it is validated before it is shown or posted back: anything
 * that is not a path on this origin is dropped and the switch falls back to
 * the full view's home.
 */
export default function FullViewOnly({ path }: { path?: string | null }) {
  const safe = path ? safeInternalPath(path) : null;
  const { loading, isAdmin } = useRole();

  return (
    <div
      data-testid="b-needs-full-view"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 14,
        maxWidth: 560,
        margin: '0 auto',
        padding: 26,
        background: 'var(--dbx-surface)',
        border: '1px solid var(--dbx-border-default)',
        borderRadius: 'var(--dbx-radius-lg)',
      }}
    >
      <h1
        style={{
          margin: 0,
          fontSize: 21,
          letterSpacing: '-0.4px',
          color: 'var(--dbx-text-primary)',
        }}
      >
        That page is part of the full view
      </h1>
      <p style={{ margin: 0, fontSize: 14.5, lineHeight: 1.55, color: 'var(--dbx-text-secondary)' }}>
        The business view covers what the project found and what to do about it. Setting a
        project up (playbooks, data sources, scope, access) is done in the full dashboard
        {!loading && !isAdmin ? ', which only admins can open. Ask an admin if you need something there.' : '.'}
      </p>
      {safe && (
        <code
          style={{
            fontSize: 12.5,
            padding: '4px 8px',
            borderRadius: 'var(--dbx-radius)',
            background: 'var(--dbx-surface-muted)',
            color: 'var(--dbx-text-tertiary)',
            wordBreak: 'break-all',
          }}
        >
          {safe}
        </code>
      )}
      <div style={{ width: '100%', maxWidth: 280 }}>
        <FullViewSwitch
          to={safe ?? '/'}
          // The query too, where there is one — a Playbook URL carries the
          // data source it was opened for, and the switch promises the page
          // they asked for, not its path. Read at submit time rather than
          // during render: this component is server-rendered, and a value
          // taken from `location` would not match the markup sent.
          withCurrentQuery
          variant="primary"
          label={safe ? 'Open it in the full view' : 'Go to the full view'}
        />
      </div>
    </div>
  );
}
