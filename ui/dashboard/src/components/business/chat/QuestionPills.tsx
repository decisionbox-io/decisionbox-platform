'use client';

/**
 * Suggested questions as pills, the way the full view shows them (Can,
 * 22 Dec): a bulb, the question, a rounded outline. Sized to the business
 * view's 16px text, as the full view's 12.5px pills are to its 14px. A long
 * question wraps; nothing is cut.
 */

import type { ReactNode } from 'react';
import Link from 'next/link';
import { IconBulb } from '@tabler/icons-react';

export function QuestionPills({
  questions,
  onPick,
  hrefOf,
  label,
  testId = 'ask-assist-suggestions',
  itemTestId = 'ask-assist-suggestion',
  style,
}: {
  questions: string[];
  /** Picking one: asks it, or fills the box. */
  onPick?: (question: string) => void;
  /** Without onPick, each pill is a link to where the question is asked. */
  hrefOf?: (question: string) => string;
  label?: ReactNode;
  testId?: string;
  itemTestId?: string;
  style?: React.CSSProperties;
}) {
  if (questions.length === 0) return null;
  return (
    <div data-testid={testId} style={style}>
      {label && (
        // The portal's section label, as "Recent" beside it.
        <h3 className="dbx-b-eyebrow" style={{ marginBottom: 12 }}>{label}</h3>
      )}
      <ul style={{ display: 'flex', flexWrap: 'wrap', gap: 6, listStyle: 'none', margin: 0, padding: 0 }}>
        {questions.map((q) => {
          const body = (
            <>
              <IconBulb size={15} aria-hidden style={{ flexShrink: 0, marginTop: 2, color: 'var(--dbx-icon-accent)' }} />
              <span>{q}</span>
            </>
          );
          return (
            <li key={q} style={{ maxWidth: '100%' }}>
              {onPick || !hrefOf ? (
                <button type="button" data-testid={itemTestId} className="dbx-b-pill" onClick={() => onPick?.(q)}>
                  {body}
                </button>
              ) : (
                <Link href={hrefOf(q)} data-testid={itemTestId} className="dbx-b-pill">
                  {body}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
