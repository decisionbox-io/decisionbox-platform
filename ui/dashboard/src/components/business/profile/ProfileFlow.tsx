'use client';

// The profile's three steps in the business view (#555): About you, Your
// area, Confirm. What each button writes, and in which order, is
// useProfileFlow's — the same hook the full view's ProfileWizard runs — so
// this file is only how the steps look here: the business view's own
// controls, in its own light and dark, with no Mantine.

import { useId, useState } from 'react';
import { IconLoader2, IconRefresh } from '@tabler/icons-react';
import { useProfileFlow } from '@/components/onboarding/useProfileFlow';
import {
  DEFAULT_LANGUAGE,
  DETAIL_LEVEL_OPTIONS,
  FUNCTION_SUGGESTIONS,
  PICK_KIND_TITLES,
  VERDICT_OPTIONS,
  answeredCount,
  calibrationGroups,
  calibrationMessage,
  languageOptionsFor,
  shownDerived,
  staleMessage,
  unavailableMessage,
  withVerdict,
  type CalibrationSet,
  type DetailLevel,
  type Pick,
  type Profile,
  type Stated,
} from '@/lib/user-profile-api';
import { ChipsInput } from './ChipsInput';
import { Segmented } from '@/components/business/kit';

// The portal's text field: 10px corners, the input border, a faint shadow.
export const field: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  minHeight: 40,
  padding: '8px 12px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  boxShadow: '0 1px 2px rgba(11, 19, 36, 0.05)',
  color: 'var(--dbx-text-primary)',
  fontSize: 14,
  fontFamily: 'inherit',
};

// The portal's form label: ink 14/20 500.
const labelStyle: React.CSSProperties = { display: 'block', fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--dbx-text-primary)', marginBottom: 6 };

// The portal's outline button: 36px, 10px corners, the input border, ink.
export const button: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  height: 36,
  padding: '0 14px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  color: 'var(--dbx-text-primary)',
  fontSize: 14,
  lineHeight: '20px',
  fontWeight: 600,
  letterSpacing: '-0.005em',
  fontFamily: 'inherit',
  cursor: 'pointer',
};

// The portal's primary button: brand blue with its glow.
export const primary: React.CSSProperties = {
  ...button,
  border: '1px solid transparent',
  background: 'var(--dbx-accent)',
  color: 'var(--dbx-accent-text)',
  boxShadow: '0 6px 18px -8px color-mix(in srgb, var(--dbx-accent) 70%, transparent), inset 0 1px 0 rgba(255, 255, 255, 0.18)',
};

const quiet: React.CSSProperties = { ...button, border: 'none', background: 'transparent', color: 'var(--dbx-text-secondary)' };

const STEPS = ['About you', 'Your area', 'Confirm'];

export interface ProfileFlowProps {
  profile: Profile;
  projectId?: string;
  /** The deferred offer: step 2 alone, for a profile accepted before there was anything to calibrate against. */
  calibrationOnly?: CalibrationSet;
  initialStep?: number;
  /** Jump between steps — a settled profile has all three behind it. */
  allowStepClick?: boolean;
  /** "Rewrite with AI" on the summary — a first run's summary was just written. */
  allowRegenerate?: boolean;
  onFinished: (p: Profile) => void;
  /** The host's own exit beside the main button: "Cancel", "Not now". */
  secondary?: { label: string; onClick: () => void; testId?: string };
}

export function ProfileFlow({
  profile,
  projectId,
  calibrationOnly,
  initialStep,
  allowStepClick,
  allowRegenerate,
  onFinished,
  secondary,
}: ProfileFlowProps) {
  const f = useProfileFlow({ profile, projectId, calibrationOnly, initialStep, onFinished });
  const deployment = profile.scope === 'deployment';
  // What is happening while a button waits on the server — writing the
  // summary is a model call and takes a few seconds, so it is said, not
  // left as a button that seems not to have been pressed.
  const [working, setWorking] = useState<string | null>(null);
  const act = (label: string, run: () => Promise<void>) => {
    setWorking(label);
    void run().finally(() => setWorking(null));
  };

  const exit = secondary ? (
    <button type="button" style={quiet} onClick={secondary.onClick} disabled={f.busy} data-testid={secondary.testId}>
      {secondary.label}
    </button>
  ) : (
    <span />
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }} data-testid="b-profile-flow" aria-busy={f.busy}>
      {f.error && (
        <div role="alert" data-testid="b-profile-error" style={{ padding: '10px 12px', borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-critical-surface)', color: 'var(--dbx-critical)', fontSize: 13.5 }}>
          {f.error}
        </div>
      )}

      {calibrationOnly ? (
        <>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>
            There is finished analysis here now. Tell us which of it is yours and we will sharpen your profile.
          </p>
          <Calibration set={calibrationOnly} picks={f.picks} onChange={f.setPicks} disabled={f.busy} />
          <Actions>
            {exit}
            <Primary busy={f.busy} onClick={() => act('Updating your profile…', f.finishCalibrationOnly)} testId="b-profile-finish">
              Save
            </Primary>
          </Actions>
        </>
      ) : (
        <>
          <Steps step={f.step} onPick={allowStepClick ? (n) => void f.jumpTo(n) : undefined} disabled={f.busy} />

          {f.step === 0 && (
            <>
              <div>
                <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>
                  {deployment
                    ? 'Tell us what this deployment is used for and we will lead with what matters. Every field is optional.'
                    : 'A couple of questions so we lead with what matters to you. Every field is optional, and you can change all of it later.'}
                </p>
                {deployment && (
                  <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}>
                    Authentication is off here, so everyone using this deployment shares one profile.
                  </p>
                )}
              </div>
              <About stated={f.stated} onChange={f.setStated} deployment={deployment} disabled={f.busy} />
              <Actions>
                {exit}
                <Primary busy={f.busy} onClick={() => act('Finding examples from your project…', f.goToCalibration)} testId="b-profile-next">
                  Continue
                </Primary>
              </Actions>
            </>
          )}

          {f.step === 1 && (
            <>
              {f.calibration ? (
                <Calibration set={f.calibration} picks={f.picks} onChange={f.setPicks} disabled={f.busy} />
              ) : (
                <p style={{ margin: 0, fontSize: 13.5, color: 'var(--dbx-text-tertiary)' }}>Loading…</p>
              )}
              <Actions>
                <button type="button" style={quiet} disabled={f.busy} onClick={() => f.setStep(0)}>
                  Back
                </button>
                <Primary busy={f.busy} onClick={() => act('Writing your profile…', f.goToConfirm)} testId="b-profile-next">
                  Continue
                </Primary>
              </Actions>
            </>
          )}

          {f.step === 2 && (
            <>
              <Summary
                profile={f.derivedProfile}
                deployment={deployment}
                summary={f.summary}
                tags={f.tags}
                onSummary={f.setSummary}
                onTags={f.setTags}
                disabled={f.busy}
                onRegenerate={allowRegenerate ? () => act('Rewriting your profile…', f.regenerate) : undefined}
              />
              <Actions>
                {secondary ? (
                  exit
                ) : (
                  <button type="button" style={quiet} disabled={f.busy} onClick={() => void f.jumpTo(1)}>
                    Back
                  </button>
                )}
                <Primary busy={f.busy} onClick={() => act('Saving…', f.finish)} testId="b-profile-finish">
                  Save my profile
                </Primary>
              </Actions>
            </>
          )}
        </>
      )}
      {working && <Working label={working} />}
    </div>
  );
}

function Actions({ children }: { children: React.ReactNode }) {
  return <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>{children}</div>;
}

function Spinner({ size = 15 }: { size?: number }) {
  return <IconLoader2 size={size} aria-hidden style={{ flexShrink: 0, animation: 'dbx-b-spin 700ms linear infinite' }} />;
}

/** The step's main button: a spinner in it while the server works. */
function Primary({ busy, onClick, testId, children }: { busy: boolean; onClick: () => void; testId: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-busy={busy}
      data-testid={testId}
      style={{ ...primary, display: 'inline-flex', alignItems: 'center', gap: 8, opacity: busy ? 0.75 : 1, cursor: busy ? 'progress' : 'pointer' }}
    >
      {busy && <Spinner />}
      {children}
    </button>
  );
}

/** What the flow is waiting on, said in words beside the spinner. */
function Working({ label }: { label: string | null }) {
  return (
    <p role="status" data-testid="b-profile-working" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 20, margin: 0, fontSize: 13, color: 'var(--dbx-text-secondary)' }}>
      {label && (
        <>
          <Spinner size={14} />
          {label}
        </>
      )}
    </p>
  );
}

/** Where the flow is: three numbered steps, reachable by a click once there is a profile to move around in. */
function Steps({ step, onPick, disabled }: { step: number; onPick?: (n: number) => void; disabled: boolean }) {
  return (
    <ol style={{ display: 'flex', gap: 6, margin: 0, padding: 0, listStyle: 'none', flexWrap: 'wrap' }} aria-label="Steps">
      {STEPS.map((name, i) => {
        const current = i === step;
        const body = (
          <>
            <span
              aria-hidden
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 22,
                height: 22,
                borderRadius: '50%',
                fontSize: 12,
                fontWeight: 700,
                background: current ? 'var(--dbx-accent)' : 'var(--dbx-surface-muted)',
                color: current ? '#FFFFFF' : 'var(--dbx-text-secondary)',
              }}
            >
              {i + 1}
            </span>
            <span style={{ fontSize: 13, fontWeight: current ? 700 : 500, color: current ? 'var(--dbx-text-primary)' : 'var(--dbx-text-secondary)' }}>{name}</span>
          </>
        );
        const look: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px 6px 6px', borderRadius: 'var(--dbx-radius-pill)' };
        return (
          <li key={name} aria-current={current ? 'step' : undefined}>
            {onPick && !current ? (
              <button type="button" disabled={disabled} onClick={() => onPick(i)} data-testid={`b-profile-step-${i}`} style={{ ...look, border: 'none', background: 'transparent', fontFamily: 'inherit', cursor: 'pointer' }}>
                {body}
              </button>
            ) : (
              <span style={look}>{body}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function About({
  stated,
  onChange,
  deployment,
  disabled,
}: {
  stated: Stated;
  onChange: (fn: (s: Stated) => Stated) => void;
  deployment: boolean;
  disabled: boolean;
}) {
  const id = useId();
  const set = <K extends keyof Stated>(key: K, value: Stated[K]) => onChange((s) => ({ ...s, [key]: value }));
  const detail = stated.detail_level ?? 'standard';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <label htmlFor={`${id}-role`} style={labelStyle}>
          {deployment ? 'Whose work is this for' : 'Your role or title'}
        </label>
        <input id={`${id}-role`} data-testid="b-profile-role" value={stated.role_title ?? ''} disabled={disabled} placeholder={deployment ? 'Supply chain team' : 'Head of Supply Chain'} onChange={(e) => set('role_title', e.target.value)} style={field} />
      </div>
      <div>
        <label htmlFor={`${id}-function`} style={labelStyle}>
          Business function
        </label>
        <input id={`${id}-function`} data-testid="b-profile-function" list={`${id}-functions`} value={stated.function ?? ''} disabled={disabled} placeholder="Commercial" onChange={(e) => set('function', e.target.value)} style={field} />
        <datalist id={`${id}-functions`}>
          {FUNCTION_SUGGESTIONS.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      </div>
      <ChipsInput label="Areas you work in" hint="Type or paste a few, separated by commas." placeholder={deployment ? 'churn, pricing, logistics' : 'churn, pricing'} value={stated.areas ?? []} onChange={(v) => set('areas', v)} disabled={disabled} testId="b-profile-areas" />
      <ChipsInput label="Decisions you make" placeholder="which plans to retire, where to put the budget" value={stated.decisions ?? []} onChange={(v) => set('decisions', v)} disabled={disabled} testId="b-profile-decisions" />
      <ChipsInput label="Numbers you watch" placeholder="churn rate, ARPU, margin" value={stated.metrics ?? []} onChange={(v) => set('metrics', v)} disabled={disabled} testId="b-profile-metrics" />
      <div>
        <label htmlFor={`${id}-goals`} style={labelStyle}>
          What do you want out of DecisionBox?
        </label>
        <textarea id={`${id}-goals`} data-testid="b-profile-goals" rows={2} value={stated.goals ?? ''} disabled={disabled} placeholder="Fewer surprises in the weekly review." onChange={(e) => set('goals', e.target.value)} style={{ ...field, resize: 'vertical' }} />
      </div>
      <div>
        <div id={`${id}-detail`} style={labelStyle}>
          How much detail do you want?
        </div>
        <Segmented
          labelledBy={`${id}-detail`}
          options={DETAIL_LEVEL_OPTIONS}
          value={detail}
          onChange={(v) => set('detail_level', v as DetailLevel)}
          disabled={disabled}
          testId="b-profile-detail"
        />
        <div style={{ marginTop: 6, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>{DETAIL_LEVEL_OPTIONS.find((o) => o.value === detail)?.hint}</div>
      </div>
      <div>
        <label htmlFor={`${id}-language`} style={labelStyle}>
          Language
        </label>
        <select id={`${id}-language`} data-testid="b-profile-language" value={stated.language ?? DEFAULT_LANGUAGE} disabled={disabled} onChange={(e) => set('language', e.target.value)} style={{ ...field, maxWidth: 320 }}>
          {languageOptionsFor(stated.language).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

function Calibration({ set, picks, onChange, disabled }: { set: CalibrationSet; picks: Pick[]; onChange: (p: Pick[]) => void; disabled: boolean }) {
  if (!set.available) {
    return (
      <p data-testid="b-profile-calibration-unavailable" style={{ margin: 0, padding: '12px 14px', borderRadius: 'var(--dbx-radius)', background: 'var(--dbx-surface-muted)', fontSize: 13.5, lineHeight: 1.55 }}>
        {calibrationMessage(set.reason)}
      </p>
    );
  }
  const groups = calibrationGroups(set);
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  const answered = answeredCount(groups, picks);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div>
        <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55 }}>
          Real findings from <strong>{set.project_name || 'your workspace'}</strong>. Which of these are yours? One tap each, and skip anything you like. There are no wrong answers.
        </p>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
          <div
            role="progressbar"
            aria-label="How many findings you have answered"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={answered}
            style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--dbx-surface-muted)', overflow: 'hidden' }}
          >
            <div style={{ width: `${total > 0 ? (answered / total) * 100 : 0}%`, height: '100%', background: answered === total && total > 0 ? 'var(--dbx-positive)' : 'var(--dbx-accent)' }} />
          </div>
          <span data-testid="b-profile-progress" style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', whiteSpace: 'nowrap' }}>
            {answered} of {total}
          </span>
        </div>
      </div>
      {groups.map((g) => (
        <section key={g.kind} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <h3 style={{ margin: 0, fontSize: 14 }}>
            {PICK_KIND_TITLES[g.kind]} <span style={{ fontWeight: 500, color: 'var(--dbx-text-tertiary)' }}>{g.rows.length}</span>
          </h3>
          {g.rows.map((row) => {
            const verdict = picks.find((p) => p.kind === row.kind && p.ref === row.ref)?.verdict ?? null;
            return (
              <div
                key={`${row.kind}:${row.ref}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                  padding: '10px 12px',
                  borderRadius: 'var(--dbx-radius)',
                  border: '1px solid var(--dbx-border-default)',
                }}
              >
                <span style={{ flex: '1 1 220px', minWidth: 0, fontSize: 13.5, lineHeight: 1.5, wordBreak: 'break-word' }}>{row.label}</span>
                <Segmented
                  ariaLabel={`Is this your area: ${row.label}`}
                  options={VERDICT_OPTIONS}
                  value={verdict}
                  onChange={(v) => onChange(withVerdict(picks, row.kind, row.ref, v as Pick['verdict']))}
                  disabled={disabled}
                  testId={`b-verdict-${row.kind}-${row.ref}`}
                />
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

function Summary({
  profile,
  deployment,
  summary,
  tags,
  onSummary,
  onTags,
  disabled,
  onRegenerate,
}: {
  profile: Profile;
  deployment: boolean;
  summary: string;
  tags: string[];
  onSummary: (v: string) => void;
  onTags: (v: string[]) => void;
  disabled: boolean;
  onRegenerate?: () => void;
}) {
  const id = useId();
  const derived = shownDerived(profile);
  const notice: React.CSSProperties = { margin: 0, padding: '10px 12px', borderRadius: 'var(--dbx-radius)', fontSize: 13, lineHeight: 1.5 };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {derived?.unavailable && (
        <p data-testid="b-profile-unavailable" style={{ ...notice, background: 'var(--dbx-caution-surface)', color: 'var(--dbx-text-primary)' }}>
          {unavailableMessage(derived.unavailable)}
        </p>
      )}
      {profile.stale && (
        <p data-testid="b-profile-stale" style={{ ...notice, background: 'var(--dbx-surface-muted)', color: 'var(--dbx-text-primary)' }}>
          {staleMessage(profile.summary_withheld)}
        </p>
      )}
      <div>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
          <label htmlFor={`${id}-summary`} style={{ ...labelStyle, marginBottom: 0 }}>
            {deployment ? "This deployment's profile" : 'Your profile'}
          </label>
          {onRegenerate && (
            <button type="button" onClick={onRegenerate} disabled={disabled} data-testid="b-profile-regenerate" style={{ ...button, display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', fontSize: 12.5 }}>
              <IconRefresh size={14} /> Rewrite with AI
            </button>
          )}
        </div>
        <div style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', marginBottom: 6 }}>
          {deployment
            ? 'Everyone using this deployment shares this profile. Edit anything that is wrong.'
            : 'Edit anything that is wrong. This is what we will use when we talk to you.'}
        </div>
        <textarea id={`${id}-summary`} data-testid="b-profile-summary" rows={6} value={summary} disabled={disabled} onChange={(e) => onSummary(e.target.value)} style={{ ...field, resize: 'vertical', lineHeight: 1.5 }} />
      </div>
      <ChipsInput label="Areas" hint="Short labels we can group by. Add or remove any." value={tags} onChange={onTags} disabled={disabled} testId="b-profile-tags" />
    </div>
  );
}

export default ProfileFlow;
