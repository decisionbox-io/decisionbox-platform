'use client';

// Your profile, in the business view (#555): what Ask and the person's bots
// know about them, and the way to change it.
//
// A settled profile opens on what it says — the summary, its areas and the
// answers it was written from — with Change and Delete. One that is not set
// up opens on the three steps. The steps are the full view's (useProfileFlow),
// drawn with the business view's own controls.
//
// `?calibrate=1` is the deferred offer from Home: a profile accepted before
// there was any finished analysis, now offered the step it was owed. The
// calibration call returns the set it stored when Home asked, so this does
// not pay for a second one.

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useBusiness } from '@/components/business/BusinessProvider';
import { ContentWidth, EmptyState, InlineError, LoadingBlocks, ScreenHero, SurfaceCard, TagPill } from '@/components/business/kit';
import { ConfirmDialog } from '@/components/business/bots/ConfirmDialog';
import { ProfileFlow } from '@/components/business/profile/ProfileFlow';
import { businessRoutes } from '@/lib/business/routes';
import {
  DETAIL_LEVEL_OPTIONS,
  MISSING,
  labelForLanguage,
  shownDerived,
  staleMessage,
  userProfileApi,
  type CalibrationSet,
  type Profile,
} from '@/lib/user-profile-api';

export default function BusinessProfilePage() {
  return (
    <Suspense fallback={<ContentWidth><LoadingBlocks rows={2} height={140} /></ContentWidth>}>
      <ProfileScreen />
    </Suspense>
  );
}

function ProfileScreen() {
  const { projectId } = useBusiness();
  const router = useRouter();
  const calibrate = useSearchParams().get('calibrate') === '1';
  const [profile, setProfile] = useState<Profile | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [saved, setSaved] = useState(false);
  const [offer, setOffer] = useState<CalibrationSet | null>(null);

  const [attempt, setAttempt] = useState(0);
  const reload = () => setAttempt((n) => n + 1);

  useEffect(() => {
    let cancelled = false;
    userProfileApi
      .get()
      .then((p) => {
        if (cancelled) return;
        setError(null);
        if (p === MISSING) setMissing(true);
        else setProfile(p);
      })
      .catch((e: Error) => {
        if (!cancelled) setError(e.message);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // The deferred offer, only when it is still owed and there is something
  // real to show for it.
  useEffect(() => {
    if (!calibrate || !projectId || profile?.status !== 'accepted' || !profile.onboarding?.calibration_offer_pending) return;
    let cancelled = false;
    userProfileApi
      .calibration(projectId)
      .then((set) => {
        if (!cancelled && set.available) setOffer(set);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [calibrate, projectId, profile]);

  const done = (p: Profile) => {
    setProfile(p);
    setEditing(false);
    setOffer(null);
    setSaved(true);
    if (calibrate) router.replace(businessRoutes.profile);
  };

  if (missing) {
    return (
      <ContentWidth>
        <EmptyState
          title="Profiles are not available here yet"
          description="This deployment's API does not serve profiles yet. It will once it has been updated to this release."
          testId="b-profile-missing"
        />
      </ContentWidth>
    );
  }
  if (error && !profile) {
    return (
      <ContentWidth>
        <InlineError message={error} onRetry={reload} testId="b-profile-load-error" />
      </ContentWidth>
    );
  }
  if (!profile) {
    return (
      <ContentWidth>
        <LoadingBlocks rows={2} height={140} />
      </ContentWidth>
    );
  }

  const deployment = profile.scope === 'deployment';
  const accepted = profile.status === 'accepted';
  const hasProfile = profile.status !== 'none';
  const reading = accepted && !editing && !offer;

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="b-profile">
        <ScreenHero
          eyebrow={deployment ? "This deployment's profile" : 'Your profile'}
          title={accepted ? profile.stated.role_title || 'What we know about you' : 'Tell us about your work'}
        >
          {deployment
            ? 'Authentication is off here, so everyone using this deployment shares this profile. The Assistant and the bots use it to answer.'
            : 'The Assistant and your bots use this to answer for you: what to lead with, how much detail, in which language.'}
        </ScreenHero>

        {saved && reading && (
          <p role="status" data-testid="b-profile-saved" style={{ margin: 0, fontSize: 13.5, color: 'var(--dbx-positive)' }}>
            Profile saved.
          </p>
        )}

        <SurfaceCard>
          {offer ? (
            <ProfileFlow profile={profile} projectId={projectId ?? undefined} calibrationOnly={offer} onFinished={done} secondary={{ label: 'Not now', onClick: () => { setOffer(null); router.replace(businessRoutes.profile); } }} />
          ) : reading ? (
            <ProfileView profile={profile} onChange={() => { setSaved(false); setEditing(true); }} />
          ) : (
            <ProfileFlow
              // Remounted per status, so a save that changes it starts the
              // flow over rather than leaving it on a step that is gone.
              key={`${profile.subject}:${profile.status}`}
              profile={profile}
              projectId={projectId ?? undefined}
              allowStepClick={accepted}
              allowRegenerate={accepted}
              onFinished={done}
              secondary={accepted ? { label: 'Cancel', onClick: () => setEditing(false), testId: 'b-profile-cancel' } : undefined}
            />
          )}
        </SurfaceCard>

        {hasProfile && (
          <div>
            <button type="button" onClick={() => setDeleting(true)} data-testid="b-profile-delete" className="dbx-b-btn dbx-b-btn-danger">
              Delete my profile
            </button>
          </div>
        )}
      </div>

      {deleting && (
        <ConfirmDialog
          title="Delete your profile?"
          body="Your answers and the summary are deleted. Nothing else about your account changes, and you can set a profile up again at any time."
          confirm="Delete"
          onCancel={() => setDeleting(false)}
          onConfirm={async () => {
            await userProfileApi.remove();
            setDeleting(false);
            setEditing(false);
            setSaved(false);
            reload();
          }}
        />
      )}
    </ContentWidth>
  );
}

/** A settled profile, read: the summary, its areas, and the answers it was written from. */
function ProfileView({ profile, onChange }: { profile: Profile; onChange: () => void }) {
  const derived = shownDerived(profile);
  const s = profile.stated;
  const list = (v?: string[]) => (v && v.length > 0 ? v.join(', ') : '');
  const rows: [string, string][] = (
    [
      ['Role', s.role_title ?? ''],
      ['Function', s.function ?? ''],
      ['Areas you work in', list(s.areas)],
      ['Decisions you make', list(s.decisions)],
      ['Numbers you watch', list(s.metrics)],
      ['What you want from it', s.goals ?? ''],
      ['Detail', DETAIL_LEVEL_OPTIONS.find((o) => o.value === (s.detail_level ?? 'standard'))?.label ?? ''],
      ['Language', s.language ? labelForLanguage(s.language) : ''],
    ] as [string, string][]
  ).filter(([, v]) => v.trim() !== '');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="b-profile-view">
      {profile.stale && (
        <p data-testid="b-profile-stale" style={{ margin: 0, padding: '10px 12px', borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-surface-muted)', fontSize: 13, lineHeight: 1.5 }}>
          {staleMessage(profile.summary_withheld)}
        </p>
      )}
      <div>
        <div className="dbx-b-eyebrow" style={{ marginBottom: 8 }}>What we use when we answer you</div>
        <p data-testid="b-profile-summary-text" style={{ margin: 0, fontSize: 15, lineHeight: '24.375px', whiteSpace: 'pre-wrap' }}>
          {derived?.summary?.trim() || 'No summary yet. Change your profile to write one.'}
        </p>
        {derived?.tags && derived.tags.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
            {derived.tags.map((t) => (
              <TagPill key={t}>{t}</TagPill>
            ))}
          </div>
        )}
      </div>
      {rows.length > 0 && (
        <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'minmax(120px, max-content) 1fr', gap: '10px 16px', fontSize: 14, lineHeight: '20px' }}>
          {rows.map(([k, v]) => (
            <div key={k} style={{ display: 'contents' }}>
              <dt style={{ color: 'var(--dbx-text-tertiary)' }}>{k}</dt>
              <dd style={{ margin: 0, wordBreak: 'break-word' }}>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div>
        <button type="button" onClick={onChange} data-testid="b-profile-change" className="dbx-b-btn dbx-b-btn-outline">
          Change
        </button>
      </div>
    </div>
  );
}
