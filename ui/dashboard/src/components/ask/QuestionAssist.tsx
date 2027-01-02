'use client';

/**
 * Question help around an Ask composer: suggested questions for an empty
 * box, and the dropdown while typing (a "did you mean" correction first,
 * then matches and completions).
 * The state is useQuestionAssist's; these only draw it. They use the
 * dashboard's --db-* tokens, which the business view maps for itself.
 */

import { IconBulb, IconClock, IconSparkles, IconCornerDownLeft, IconTextSpellcheck } from '@tabler/icons-react';
import type { QuestionAssist } from '@/components/ask/useQuestionAssist';

/** Up to three questions to start with, or to follow the last answer with. */
export function SuggestedQuestions({
  assist,
  onPick,
  label = 'Suggested questions',
}: {
  assist: QuestionAssist;
  onPick: (question: string) => void;
  label?: string;
}) {
  if (assist.suggestions.length === 0) return null;
  return (
    <div data-testid="ask-assist-suggestions" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>
      <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>{label}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {assist.suggestions.map((q) => (
          <button
            key={q}
            type="button"
            data-testid="ask-assist-suggestion"
            onClick={() => onPick(q)}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%',
              fontSize: 12.5, fontFamily: 'inherit', textAlign: 'left', cursor: 'pointer',
              color: 'var(--db-text-secondary)', background: 'var(--db-bg-white)',
              border: '1px solid var(--db-border-default)', borderRadius: 16, padding: '5px 12px',
            }}
          >
            <IconBulb size={13} style={{ flexShrink: 0, color: 'var(--db-blue-text)' }} />
            <span>{q}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * The dropdown while typing. Rendered inside a positioned wrapper around the
 * input; it opens upwards, since the composer sits at the foot of the page.
 */
export function AssistDropdown({ assist, onPick }: { assist: QuestionAssist; onPick: (question: string) => void }) {
  if (assist.items.length === 0) return null;
  return (
    <div
      role="listbox"
      aria-label="Question suggestions"
      data-testid="ask-assist-dropdown"
      style={{
        position: 'absolute', left: 0, right: 0, bottom: '100%', marginBottom: 6, zIndex: 20,
        background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
        borderRadius: 10, boxShadow: '0 6px 24px rgba(0,0,0,0.12)', padding: 4, overflow: 'hidden',
      }}
    >
      {assist.items.map((item, i) => (
        <div
          key={`${item.source}-${item.text}`}
          role="option"
          aria-selected={i === assist.highlight}
          data-testid="ask-assist-item"
          data-source={item.source}
          // mousedown, not click: the input keeps its focus.
          onMouseDown={(e) => { e.preventDefault(); onPick(item.text); }}
          style={{
            display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderRadius: 7,
            cursor: 'pointer', fontSize: 13, color: 'var(--db-text-primary)',
            background: i === assist.highlight ? 'var(--db-bg-muted)' : 'transparent',
          }}
        >
          {item.source === 'correction'
            ? <IconTextSpellcheck size={14} style={{ flexShrink: 0, color: 'var(--db-blue-text)' }} aria-hidden />
            : item.source === 'yours'
            ? <IconClock size={14} style={{ flexShrink: 0, color: 'var(--db-text-tertiary)' }} aria-label="You asked this before" />
            : item.source === 'completion'
              ? <IconSparkles size={14} style={{ flexShrink: 0, color: 'var(--db-blue-text)' }} aria-label="Suggested completion" />
              : <IconBulb size={14} style={{ flexShrink: 0, color: 'var(--db-blue-text)' }} aria-label="Suggested question" />}
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item.source === 'correction' && <span style={{ color: 'var(--db-text-secondary)' }}>Did you mean: </span>}
            {item.text}
          </span>
          {i === assist.highlight && <IconCornerDownLeft size={13} style={{ color: 'var(--db-text-tertiary)' }} />}
        </div>
      ))}
      <div style={{ padding: '4px 10px 2px', fontSize: 10.5, color: 'var(--db-text-tertiary)' }}>
        ↑↓ to choose · Tab to use · Esc to hide{assist.thinking ? ' · finding more…' : ''}
      </div>
    </div>
  );
}
