'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { IconBriefcase, IconLogout } from '@tabler/icons-react';
import { BUSINESS_MODE } from '@/lib/business/view-mode';
import { BUSINESS_ROOT } from '@/lib/business/routes';
import { isProjectId } from '@/lib/business/project-store';

// UserMenu renders the signed-in user's avatar, name and a sign-out
// button at the bottom of the AppShell sidebar. The identity is sourced
// from `GET /api/v1/me` — a single endpoint the tenant API exposes
// regardless of which auth backend is registered (NoAuth, OIDC,
// cloud-SSO chain). The dashboard middleware proxies the call to the
// API with whatever bearer is available, so this component does not
// need to know which auth flow brought the user in.
//
// Returns null while the fetch is in flight or if the request fails
// (typically: NoAuth deployments where /me returns "anonymous" and we
// could render a generic badge, or AUTH_ENABLED=false dashboards that
// have no concept of user identity at all). The same null-result
// behavior matches the previous useSession-based render so the OSS
// dashboard's unauthenticated mode keeps the sidebar's footer empty.
//
// This component is a separate file from AppShell.tsx so a downstream
// image can overlay just this small file rather than duplicating the
// 461-line shell — see the cloud-enterprise tenant overlay's middleware
// for the matching cloud-SSO logout interception.

interface MePrincipal {
  sub: string;
  email: string;
  org_id: string;
  roles: string[];
}

interface APIResponse<T> {
  data?: T;
  error?: string;
}

export default function UserMenu() {
  const [me, setMe] = useState<MePrincipal | null>(null);
  // The project being read, so switching to the business view opens on it
  // rather than on whatever was last active.
  const params = useParams<{ id?: string }>();
  const projectId = isProjectId(params?.id) ? params!.id! : null;

  useEffect(() => {
    let cancelled = false;
    fetch('/api/v1/me', { credentials: 'include' })
      .then(async (r) => {
        if (!r.ok) return null;
        const body = (await r.json()) as APIResponse<MePrincipal>;
        return body.data ?? null;
      })
      .catch(() => null)
      .then((principal) => {
        if (cancelled) return;
        setMe(principal);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Hide the menu for the anonymous principal that NoAuth deployments
  // return — there is no real identity to display and no useful logout
  // action.
  // Who is signed in, when anyone is. A deployment with AUTH_ENABLED=false
  // resolves every caller as `anonymous`: there is no name to show and
  // nothing to sign out of, but there IS still a reader who may want the
  // business view, and a preference cookie needs no identity to belong to.
  const identified = Boolean(me && me.sub !== 'anonymous');

  // Fall back to email when no name is exposed — many IdPs (Auth0,
  // Okta) don't include a preferred_name claim in access tokens.
  const displayName = me ? me.email || me.sub : '';
  const avatarLetter = (displayName || '?').charAt(0).toUpperCase();

  return (
    <div style={{
      borderTop: '1px solid var(--db-border-default)',
      padding: '12px',
    }}>
      {/* The business view (#519) — a second, read-only UI that mirrors the
          mobile client, for a reader who wants what the project found rather
          than how it is set up. A plain form POST so it works without
          JavaScript and the next paint is already the business shell. */}
      <form method="post" action="/view-mode" style={{ padding: '0 10px 8px' }}>
        <input type="hidden" name="mode" value={BUSINESS_MODE} />
        <input type="hidden" name="to" value={BUSINESS_ROOT} />
        {projectId ? <input type="hidden" name="project" value={projectId} /> : null}
        <button
          type="submit"
          data-testid="business-view-switch"
          title="A simpler, read-only view: what changed, what needs attention, what to do"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            padding: '7px 10px',
            borderRadius: 6,
            border: '1px solid var(--db-border-default)',
            background: 'var(--db-bg-white)',
            color: 'var(--db-text-secondary)',
            fontSize: 12.5,
            fontWeight: 500,
            fontFamily: 'inherit',
            cursor: 'pointer',
          }}
        >
          <IconBriefcase size={14} />
          <span>Business view</span>
        </button>
      </form>
      {identified && (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '8px 10px',
      }}>
        <div style={{
          width: 28,
          height: 28,
          borderRadius: '50%',
          background: 'var(--db-bg-muted)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 12,
          fontWeight: 600,
          flexShrink: 0,
        }}>
          {avatarLetter}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {displayName}
          </div>
        </div>
        <button
          onClick={() => {
            // /api/auth/logout is the canonical logout endpoint. The
            // cloud-enterprise overlay's middleware intercepts this
            // path when the cloud-SSO cookie is present and clears it
            // before redirecting to the portal; otherwise it falls
            // through to Auth.js's signout flow. Either way, clicking
            // sign-out always lands the user on the right surface.
            window.location.href = '/api/auth/logout';
          }}
          title="Sign out"
          style={{
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: 4,
            display: 'flex',
            color: 'var(--db-text-tertiary)',
            borderRadius: 4,
          }}
        >
          <IconLogout size={16} />
        </button>
      </div>
      )}
    </div>
  );
}
