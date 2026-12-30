'use client';

// "DecisionBox is learning your work" (Can, 25 Dec 2026; his mockup, Codex's
// layout), once for each new project. The Assistant at work on the left; on
// the right, what the workspace has understood so far, each line in the words
// a step stored (the file reading's summary, its tables and assumptions, the
// playbook's topics), never one made up, and what it is doing now.

import { IconCheck, IconFileSpreadsheet, IconAlertTriangle } from '@tabler/icons-react';
import { AssistantAvatar } from '@/components/business/bots/BotAvatar';
import { botsReady, type ProjectSetup } from '@/lib/business/project-setup-api';

export default function LearningScreen({
  setup,
  onRetry,
  onMeet,
}: {
  setup: ProjectSetup;
  onRetry: () => void;
  onMeet: () => void;
}) {
  const understood = setup.understood ?? [];
  const failed = setup.status === 'failed';
  const ready = botsReady(setup);
  const from = setup.start === 'files' ? 'your files' : 'your data';

  return (
    <div className="dbx-b-learngrid" data-testid="b-setup-learning">
      <div>
        <h1 className="dbx-b-title" style={{ margin: 0, fontSize: 40, lineHeight: '46px', letterSpacing: '-0.03em', maxWidth: '20ch' }}>
          DecisionBox is learning your work from {from}
        </h1>
        <div className="dbx-b-learnstage" aria-hidden>
          <AssistantAvatar size={160} working={!failed && !ready} />
          {!failed && !ready && (
            <div className="dbx-b-learnfiles">
              {[22, 30, 38].map((s) => (
                <span key={s} className="dbx-b-learnfile" style={{ width: s + 18, height: s + 18 }}>
                  <IconFileSpreadsheet size={s * 0.7} />
                </span>
              ))}
            </div>
          )}
        </div>
        {ready ? (
          <button type="button" className="dbx-b-btn dbx-b-btn-primary" data-testid="b-setup-meet" onClick={onMeet}>
            Meet your bots
          </button>
        ) : (
          <p style={{ margin: 0, maxWidth: '52ch', fontSize: 16, lineHeight: '24px', color: 'var(--dbx-text-secondary)' }}>
            This takes a few minutes. You can close this page: it carries on, and your bots will write to you when they find something.
          </p>
        )}
      </div>

      <div className="dbx-b-panel" style={{ padding: 28 }} data-testid="b-setup-understood">
        <h2 style={{ margin: 0, fontSize: 20, lineHeight: '26px' }}>What we understand so far</h2>
        <ul className="dbx-b-understood">
          {understood.map((u) => (
            <li key={u.key} data-testid="b-setup-understood-line">
              <IconCheck size={20} style={{ color: 'var(--dbx-accent)', marginTop: 1 }} />
              <div>
                <b>{u.title}</b>
                {u.detail && <span className="dbx-b-understooddetail">{u.detail}</span>}
              </div>
            </li>
          ))}
          {failed ? (
            <li data-testid="b-setup-failed">
              <IconAlertTriangle size={20} style={{ color: 'var(--dbx-critical)', marginTop: 1 }} />
              <div>
                <b>{setup.error || 'Something went wrong.'}</b>
                <button type="button" className="dbx-b-btn dbx-b-btn-outline" data-testid="b-setup-retry" onClick={onRetry} style={{ marginTop: 10 }}>
                  Try again
                </button>
              </div>
            </li>
          ) : (
            setup.current && (
              <li data-testid="b-setup-current" style={{ alignItems: 'center' }}>
                <span className="dbx-b-dots" aria-hidden>
                  <i />
                  <i />
                  <i />
                </span>
                <span style={{ fontSize: 16, lineHeight: '22px', color: 'var(--dbx-text-secondary)' }}>{setup.current}</span>
              </li>
            )
          )}
        </ul>
      </div>
    </div>
  );
}
