// The parts of a bot's brief a person reads and edits, in one place so the
// interview and the About tab name them the same way.

import type { Brief } from '@/lib/bots-api';

export type BriefKey = keyof Pick<Brief, 'purpose' | 'watches' | 'writes_when' | 'cant_do' | 'style'>;

export interface BriefField {
  key: BriefKey;
  label: string;
  hint: string;
  /** Shown in an empty field. */
  placeholder: string;
  /** Left out of the interview's brief while empty: nothing missing is the usual case. */
  hideWhenEmpty?: boolean;
}

export const BRIEF_FIELDS: BriefField[] = [
  {
    key: 'purpose',
    label: 'What it is for',
    hint: 'What it does for you, and why you need it.',
    placeholder: 'Keeps an eye on deliveries into Rio so I can act on delays before customers complain.',
  },
  {
    key: 'watches',
    label: 'What it watches',
    hint: 'The numbers, places, products or customers it keeps an eye on.',
    placeholder: 'On-time delivery rate and late orders, by city.',
  },
  {
    key: 'writes_when',
    label: 'When it writes to you',
    hint: 'What makes it write to you first. Its schedules and alerts are listed beside its updates and chat.',
    placeholder: 'After a learning session finds a delivery problem, and every Monday morning.',
  },
  {
    key: 'cant_do',
    label: 'What it can’t answer',
    hint: 'Things you asked for that your project’s data does not hold. It tells you so instead of guessing.',
    placeholder: 'Nothing so far.',
    hideWhenEmpty: true,
  },
  {
    key: 'style',
    label: 'How you like answers',
    hint: 'Length, tone and format: short or detailed, numbers first, a table.',
    placeholder: 'Short, numbers first.',
  },
];
