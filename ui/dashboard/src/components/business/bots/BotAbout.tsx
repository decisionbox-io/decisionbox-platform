'use client';

// A bot's About tab. A person's own bot: its name, shape and colour, its
// brief to edit by hand, asking it again, and deleting it. A Team Bot: what
// its topic is, and for the people who may edit the playbook, its name and
// look for everyone in the project.

import { useState } from 'react';
import { BotAvatar, BOT_COLORS, BOT_SHAPES } from '@/components/business/bots/BotAvatar';
import { BRIEF_FIELDS, type BriefKey } from '@/components/business/bots/briefFields';
import { botsApi, type Bot, type BotChange, type BotColor, type BotShape } from '@/lib/bots-api';
import { Panel, SectionLabel } from '@/components/business/kit';

/** A row of shapes and a row of colours to pick a bot's look from. */
export function LookPicker({
  name,
  shape,
  color,
  onShape,
  onColor,
  team = false,
}: {
  name: string;
  shape: BotShape;
  color: BotColor;
  onShape: (s: BotShape) => void;
  onColor: (c: BotColor) => void;
  /** A Team Bot: DecisionBox's blue, so only its outline is a choice. */
  team?: boolean;
}) {
  const cell = (on: boolean): React.CSSProperties => ({
    border: on ? '2px solid var(--dbx-text-primary)' : '2px solid transparent',
    borderRadius: 'var(--dbx-radius)',
    padding: 3,
    background: 'transparent',
    cursor: 'pointer',
    lineHeight: 0,
  });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="radiogroup" aria-label="Shape">
        {BOT_SHAPES.map((sh) => (
          <button key={sh} type="button" role="radio" aria-checked={shape === sh} aria-label={sh}
            data-testid={`b-bot-shape-${sh}`} onClick={() => onShape(sh)} style={cell(shape === sh)}>
            <BotAvatar name={name || '?'} color={color} shape={sh} size={34} team={team} still />
          </button>
        ))}
      </div>
      {!team && (
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="radiogroup" aria-label="Colour">
        {(Object.keys(BOT_COLORS) as BotColor[]).map((c) => (
          <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c === 'rose' ? 'magenta' : c}
            data-testid={`b-bot-color-${c}`} onClick={() => onColor(c)}
            style={{ ...cell(color === c), borderRadius: '50%' }}>
            <span style={{ display: 'block', width: 22, height: 22, borderRadius: '50%', background: BOT_COLORS[c] }} />
          </button>
        ))}
      </div>
      )}
    </div>
  );
}

/** A Team Bot's About: its topic, and its name and look for an admin. */
function TeamAbout({ projectId, bot, canManage, onBot }: { projectId: string; bot: Bot; canManage: boolean; onBot: (bot: Bot) => void }) {
  const [name, setName] = useState(bot.name);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const save = async (change: { name?: string; shape?: BotShape; color?: BotColor }) => {
    setError(null);
    setSaved(false);
    try {
      const t = await botsApi.changeTeam(projectId, bot.area_id ?? '', change);
      onBot({ ...bot, name: t.name, shape: t.shape, color: t.color });
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div data-testid="b-bot-about" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720 }}>
      {/* The portal's section: an eyebrow over a panel. */}
      <section>
        <SectionLabel>What {bot.name} reports on</SectionLabel>
        <Panel>
          <p data-testid="b-team-topic" style={{ margin: 0, fontSize: 15, lineHeight: '24.375px', color: 'var(--dbx-text-primary)' }}>
            {bot.brief.watches || bot.brief.purpose}
          </p>
          <p style={{ margin: '8px 0 0', fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-secondary)' }}>
            A Team Bot of this project. Everyone in the project has it; what it writes to you is chosen for you, from your profile.
          </p>
        </Panel>
      </section>
      {canManage && (
        <section data-testid="b-team-manage" className="dbx-b-panel" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <label style={label} htmlFor="b-team-name">Name, for everyone in the project</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input id="b-team-name" data-testid="b-team-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} className="dbx-b-input" style={{ maxWidth: 320 }} />
            <button type="button" disabled={name.trim() === bot.name} data-testid="b-team-rename"
              onClick={() => void save({ name })}
              className="dbx-b-btn dbx-b-btn-primary" style={{ height: 40 }}>
              Rename
            </button>
          </div>
          <LookPicker name={bot.name} shape={bot.shape} color={bot.color} team
            onShape={(sh) => void save({ shape: sh })} onColor={(c) => void save({ color: c })} />
          {saved && <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>Saved for everyone.</span>}
          {error && <div role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>{error}</div>}
        </section>
      )}
    </div>
  );
}


// The portal's form label: ink 14/20 500.
const label: React.CSSProperties = { fontSize: 14, lineHeight: '20px', fontWeight: 500, color: 'var(--dbx-text-primary)' };

export function BotAbout({
  projectId,
  bot,
  onBot,
  onReshape,
  onDeleted,
  canManageTeam = false,
}: {
  projectId: string;
  bot: Bot;
  onBot: (bot: Bot) => void;
  onReshape: () => void;
  onDeleted: () => void;
  /** The caller may rename a Team Bot and change its look. */
  canManageTeam?: boolean;
}) {
  if (bot.kind === 'team') return <TeamAbout projectId={projectId} bot={bot} canManage={canManageTeam} onBot={onBot} />;
  return <OwnAbout projectId={projectId} bot={bot} onBot={onBot} onReshape={onReshape} onDeleted={onDeleted} />;
}

function OwnAbout({
  projectId,
  bot,
  onBot,
  onReshape,
  onDeleted,
}: {
  projectId: string;
  bot: Bot;
  onBot: (bot: Bot) => void;
  onReshape: () => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(bot.name);
  const [brief, setBrief] = useState<Record<BriefKey, string>>({
    purpose: bot.brief.purpose,
    watches: bot.brief.watches,
    writes_when: bot.brief.writes_when,
    cant_do: bot.brief.cant_do,
    style: bot.brief.style,
  });
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const save = async (change: BotChange) => {
    setError(null);
    setSaved(false);
    try {
      onBot(await botsApi.change(projectId, bot.id, change));
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const dirty = name.trim() !== bot.name || BRIEF_FIELDS.some((f) => brief[f.key] !== bot.brief[f.key]);

  return (
    <div data-testid="b-bot-about" style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720 }}>
      <section className="dbx-b-panel" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <label style={label} htmlFor="b-bot-name">Name</label>
        <input id="b-bot-name" data-testid="b-bot-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} className="dbx-b-input" style={{ maxWidth: 360 }} />
        <LookPicker name={name || bot.name} shape={bot.shape} color={bot.color}
          onShape={(sh) => void save({ shape: sh })} onColor={(c) => void save({ color: c })} />
      </section>

      {BRIEF_FIELDS.map((f) => (
        <section key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <label style={label} htmlFor={`b-bot-brief-edit-${f.key}`}>{f.label}</label>
          <span id={`b-bot-brief-hint-${f.key}`} data-testid={`b-bot-brief-hint-${f.key}`} style={{ fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' }}>{f.hint}</span>
          <textarea
            id={`b-bot-brief-edit-${f.key}`}
            data-testid={`b-bot-brief-edit-${f.key}`}
            value={brief[f.key]}
            placeholder={f.placeholder}
            aria-describedby={`b-bot-brief-hint-${f.key}`}
            maxLength={600}
            rows={f.key === 'purpose' ? 3 : 2}
            onChange={(e) => setBrief((b) => ({ ...b, [f.key]: e.target.value }))}
            className="dbx-b-input"
            style={{ height: 'auto', resize: 'vertical', lineHeight: '20px' }}
          />
        </section>
      ))}

      {error && <div role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>{error}</div>}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          type="button"
          disabled={!dirty}
          data-testid="b-bot-about-save"
          onClick={() => void save({ ...(name.trim() !== bot.name ? { name } : {}), brief })}
          className="dbx-b-btn dbx-b-btn-primary"
        >
          Save
        </button>
        {saved && !dirty && <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>Saved.</span>}
        <button type="button" className="dbx-b-btn dbx-b-btn-outline" onClick={onReshape} data-testid="b-bot-reshape">
          Have {bot.name} ask me again
        </button>
      </div>

      <section style={{ borderTop: '1px solid var(--dbx-border-default)', paddingTop: 16, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        {!confirmDelete ? (
          <button type="button" className="dbx-b-btn dbx-b-btn-danger" onClick={() => setConfirmDelete(true)} data-testid="b-bot-delete">
            Delete {bot.name}
          </button>
        ) : (
          <>
            <span style={{ fontSize: 14, lineHeight: '20px' }}>Delete {bot.name}, its conversation, its notes, schedules and alerts?</span>
            <button
              type="button"
              // The portal's destructive confirmation: red text on a red wash.
              className="dbx-b-btn"
              style={{ background: 'var(--dbx-critical-surface)', color: 'var(--dbx-critical)' }}
              data-testid="b-bot-delete-confirm"
              onClick={() => botsApi.remove(projectId, bot.id).then(onDeleted, (e: Error) => setError(e.message))}
            >
              Delete
            </button>
            <button type="button" className="dbx-b-btn dbx-b-btn-outline" onClick={() => setConfirmDelete(false)}>Cancel</button>
          </>
        )}
      </section>
    </div>
  );
}
