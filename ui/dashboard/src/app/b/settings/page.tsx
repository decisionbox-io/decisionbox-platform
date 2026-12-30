'use client';

// Settings (#519): the signed-in person, the active project, and the switch
// back to the full view.
//
// Mirrors the mobile client's settings screen (`features/settings/
// settings_screen.dart`): identity only where there is one, the project
// everything is scoped to, the deployment's versions, the way out. Nothing
// here configures anything. An admin's project and organisation settings are
// the other pages of Settings (24 Dec 2026), listed beside this one.


import { IconDeviceLaptop, IconLogout, IconMoon, IconSettings, IconSun } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { api, type SystemInfo } from '@/lib/api';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useBusinessTheme } from '@/components/business/BusinessTheme';
import ProjectSwitcher from '@/components/business/ProjectSwitcher';
import FullViewSwitch from '@/components/business/FullViewSwitch';
import { useRole } from '@/lib/role';
import ProfileEntry from '@/components/business/ProfileEntry';
import { ContentWidth, PageHeader, Panel, SectionLabel } from '@/components/business/kit';
import { THEMES, themeLabel, type BusinessTheme } from '@/lib/business/theme';

export default function BusinessSettingsPage() {
  const { isAdmin } = useRole();
  const { project, projectId, me, signedIn, isAnonymous, identityResolved } = useBusiness();
  const { theme, dark, setTheme } = useBusinessTheme();
  const [system, setSystem] = useState<SystemInfo | null>(null);
  // The API's own version is what a reader means by "which DecisionBox is
  // this"; the inventory lists every component, so the API's entry is the one
  // to show rather than all of them.
  const deploymentVersion =
    system?.components?.find((c) => c.name.toLowerCase() === 'api')?.version ??
    system?.components?.find((c) => c.version)?.version ??
    null;

  useEffect(() => {
    let cancelled = false;
    api
      .getSystemInfo()
      .then((info) => {
        if (!cancelled) setSystem(info);
      })
      // A deployment that does not serve the inventory simply shows no
      // version. It is context, not something to fail a screen over.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <ContentWidth>
      {/* The portal's page: an eyebrow and a title on the canvas, then each
          section's eyebrow over its panel, 32px apart. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 32 }} data-testid="b-settings">
        <PageHeader eyebrow="Settings" title={signedIn ? me?.email || me?.sub : 'This deployment'} size={28} />

        <section>
          <SectionLabel note="Everything in this view is scoped to one project.">Project</SectionLabel>
          <div style={{ maxWidth: 360 }}>
            <ProjectSwitcher />
          </div>
        </section>

        <section>
          <SectionLabel note="This browser only. It is remembered here, not on your account.">Appearance</SectionLabel>
          <Panel testId="b-settings-appearance">
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {THEMES.map((option) => (
                <ThemeChoice
                  key={option}
                  option={option}
                  chosen={theme === option}
                  onPick={() => setTheme(option)}
                />
              ))}
            </div>
            <p style={{ margin: '12px 0 0', fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
              {theme === 'system'
                ? `Following your device, which is asking for ${dark ? 'dark' : 'light'} right now.`
                : `Always ${theme}, whatever your device is set to.`}
            </p>
          </Panel>
        </section>

        {identityResolved && (
          <section>
            <SectionLabel>You</SectionLabel>
            <Panel rows testId="b-settings-identity">
              {signedIn ? (
                <>
                  <Row label="Signed in as" value={me?.email || me?.sub || ''} />
                  {me?.roles && me.roles.length > 0 && <Row label="Roles" value={me.roles.join(', ')} />}
                  {me?.org_id && <Row label="Organisation" value={me.org_id} />}
                  <ProfileEntry />
                </>
              ) : (
                // Worth saying rather than leaving blank: it is also why
                // saved lists and read marks here are a shared shelf.
                <>
                  <Row
                    label="Sign-in"
                    value={
                      isAnonymous
                        ? 'This deployment does not sign people in, so saved lists and read marks are shared with everyone who uses it.'
                        : 'Who you are could not be read from this deployment.'
                    }
                  />
                  {/* One profile for everyone here, which the page says. */}
                  {isAnonymous && <ProfileEntry />}
                </>
              )}
            </Panel>
          </section>
        )}

        {/* Only admins can open the full view (21 Dec 2026). */}
        {isAdmin && (
        <section>
          <SectionLabel note="New projects and learning sessions are there.">The full view</SectionLabel>
          <Panel testId="b-settings-full-view">
            <p style={{ margin: '0 0 16px', fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
              <IconSettings size={14} style={{ verticalAlign: '-2px', marginRight: 6 }} />
              A project&apos;s settings, data sources, playbook and access are here in Settings.
              Creating a project and running learning sessions are still in the full dashboard.
              Switching back is always one click, from here or from the sidebar.
            </p>
            <div style={{ maxWidth: 280 }}>
              <FullViewSwitch variant="primary" projectId={projectId} label="Go to the full view" />
            </div>
          </Panel>
        </section>
        )}

        {(deploymentVersion || project) && (
          <section>
            <SectionLabel>About</SectionLabel>
            <Panel rows testId="b-settings-about">
              {deploymentVersion && <Row label="DecisionBox" value={deploymentVersion} />}
              {project?.language && <Row label="Output language" value={project.language} />}
            </Panel>
          </section>
        )}

        {signedIn && (
          <button
            type="button"
            // A button, not a link. Next prefetches a <Link> that comes into
            // view, and prefetching /api/auth/logout hands the IdP an
            // end-session request nobody asked for — seen in a browser as a
            // logout call fired by simply opening this page. The full view's
            // user menu signs out the same way, for the same reason.
            onClick={() => {
              window.location.href = '/api/auth/logout';
            }}
            data-testid="b-sign-out"
            className="dbx-b-btn dbx-b-btn-outline"
            style={{ alignSelf: 'flex-start' }}
          >
            <IconLogout size={16} />
            Sign out
          </button>
        )}
      </div>
    </ContentWidth>
  );
}

/** One of system / light / dark, as a chip. */
function ThemeChoice({
  option,
  chosen,
  onPick,
}: {
  option: BusinessTheme;
  chosen: boolean;
  onPick: () => void;
}) {
  const Icon = option === 'light' ? IconSun : option === 'dark' ? IconMoon : IconDeviceLaptop;
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={chosen}
      data-testid={`b-theme-${option}`}
      // The portal's outline button; the chosen one has the ink border and
      // the portal's pale blue, as its selected options do.
      className="dbx-b-btn dbx-b-btn-outline"
      style={chosen ? { borderColor: 'var(--dbx-text-primary)', background: 'var(--dbx-surface-hover)' } : undefined}
    >
      <Icon size={16} />
      {themeLabel(option)}
    </button>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    // The portal's key-value row: muted label, the value right-aligned in ink.
    <div
      style={{
        display: 'flex',
        gap: 16,
        alignItems: 'baseline',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        padding: '10px 16px',
        fontSize: 14,
        lineHeight: '20px',
      }}
    >
      <span style={{ color: 'var(--dbx-text-tertiary)' }}>{label}</span>
      <span style={{ flex: '1 1 200px', minWidth: 0, textAlign: 'right', color: 'var(--dbx-text-primary)' }}>{value}</span>
    </div>
  );
}
