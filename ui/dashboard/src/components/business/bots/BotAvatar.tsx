'use client';

import { useId } from 'react';
import type { BotColor, BotShape } from '@/lib/bots-api';
import styles from './BotFace.module.css';

// A bot's face: the Box family, second version (Can, 22 Dec 2026). Every bot
// is the DecisionBox box (a notch on the left where data goes in, a point on
// the right where findings come out) drawn on a 20 pixel grid, with two white
// eyes straight on the body. No mouth, no feelings about results; flat colour.
//
// DecisionBox's own bots (the Assistant, the Team Bots) are blue; people's
// own bots are teal, violet, magenta, indigo or slate. Red, orange, amber and
// green are never bot colours: they mean severity. The outline comes from the
// bot's stored shape; the plain box is the Assistant's alone.
//
// The same drawing is in the mobile app (bot_face.dart): keep them in step.

/** The outlines on the 20 x 20 grid, before the notch is cut. */
const OUTLINES = {
  box: <rect x="0" y="2" width="16" height="16" rx="3" />,
  round: <circle cx="8.5" cy="10" r="8.5" />,
  arch: <path d="M0 17V9.5a8.25 8.5 0 0 1 16.5 0V17a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2Z" />,
  hex: <path d="M7.2 .8a2.4 2.4 0 0 1 2.4 0L15.4 4.2a2.4 2.4 0 0 1 1.2 2.1V13.7a2.4 2.4 0 0 1-1.2 2.1L9.6 19.2a2.4 2.4 0 0 1-2.4 0L1.2 15.8A2.4 2.4 0 0 1 0 13.7V6.3A2.4 2.4 0 0 1 1.2 4.2Z" />,
  clover: <path d="M8.5 2.2A4.9 4.9 0 0 1 16 8.4L16 11.6A4.9 4.9 0 0 1 8.5 17.8A4.9 4.9 0 0 1 1 11.6L1 8.4A4.9 4.9 0 0 1 8.5 2.2Z" />,
  ears: <path d="M0 2.2C0 .6 1.7 .3 2.6 1.4L5 4.5H11.5L13.9 1.4C14.8 .3 16.5 .6 16.5 2.2V15a4 4 0 0 1-4 4H4a4 4 0 0 1-4-4Z" />,
  drop: <path d="M6.9 1.2a2 2 0 0 1 3.2 0C12.5 4.3 16.8 7.4 16.8 11.4A8.3 8 0 0 1 .2 11.4C.2 7.4 4.5 4.3 6.9 1.2Z" />,
  cup: <path d="M2 1.5H14.5a2 2 0 0 1 2 2V10.5a8.25 8.5 0 0 1-16.5 0V3.5a2 2 0 0 1 2-2Z" />,
} as const;

type Outline = keyof typeof OUTLINES;

/** Where the eyes sit on each outline; 7 unless set. */
const EYE_Y: Partial<Record<Outline, number>> = { drop: 8, ears: 8, arch: 7, clover: 7, cup: 6 };

/** The notch on the left, cut out of every outline. */
const NOTCH = 'M-9 -9H30V30H-9V22.2L2.2 10L-9 -2.2Z';

/** The point on the right, where findings come out. */
const POINT = 'M14 6L19.4 9.4a.7 .7 0 0 1 0 1.2L14 14Z';

/**
 * Each stored shape as an outline. The first seven are the seven bot
 * outlines, so the first seven bots in a project never share one; the last
 * three are older shapes, drawn as one of the seven.
 */
const FACES: Record<BotShape, Outline> = {
  round: 'round',
  squircle: 'cup',
  pill: 'arch',
  drop: 'drop',
  hexagon: 'hex',
  diamond: 'ears',
  flower: 'clover',
  burst: 'round',
  cloud: 'cup',
  leaf: 'arch',
};

/** The shapes a person can pick from, in the picker's order. */
export const BOT_SHAPES: BotShape[] = ['round', 'squircle', 'pill', 'drop', 'hexagon', 'diamond', 'flower'];

/** DecisionBox's blue, for its own bots. */
export const DECISIONBOX_BLUE = '#008AD7';

/** Grey, for a bot that can't reach its data. */
const STUCK_GREY = '#7C8794';

/** The five colours of people's own bots, by the value the server stores. */
export const BOT_COLORS: Partial<Record<BotColor, string>> = {
  teal: '#12858A',
  violet: '#6E56CF',
  rose: '#B83B86',
  indigo: '#3F4DB8',
  slate: '#55606E',
};

/** Older stored colours, drawn as the nearest of the five. */
const LEGACY_COLORS: Record<string, BotColor> = {
  green: 'teal',
  lime: 'teal',
  blue: 'indigo',
  amber: 'slate',
  orange: 'rose',
};

/** What a face is doing; each also has words or a count beside it. */
export type BotState = 'idle' | 'work' | 'found' | 'alert' | 'ask' | 'stuck' | 'off' | 'draft';

/** The Assistant's face: the plain box. */
export const ASSISTANT_FACE = { shape: 'box', fill: DECISIONBOX_BLUE };

export function colorOf(color?: string, team = false): string {
  if (team) return DECISIONBOX_BLUE;
  const key = (color && color in BOT_COLORS ? color : LEGACY_COLORS[color ?? '']) as BotColor | undefined;
  return BOT_COLORS[key ?? 'teal'] ?? BOT_COLORS.teal!;
}

function outlineOf(shape?: string): Outline {
  if (shape === 'box') return 'box';
  return FACES[(shape as BotShape) in FACES ? (shape as BotShape) : 'round'];
}

/** A face in a given colour: the drawing behind every bot's face. */
export function Face({ shape, fill, size = 32, working = false, state, label, still = false, seed = '' }: {
  shape?: string;
  fill: string;
  size?: number;
  working?: boolean;
  /** What it is doing; `working` is the same as 'work'. */
  state?: BotState;
  /** Spoken name when the face stands alone; decorative otherwise. */
  label?: string;
  /**
   * In a list, only a bot that is doing something moves (the avatar spec):
   * a ready bot there holds still instead of breathing and blinking.
   */
  still?: boolean;
  /** Staggers the idle motion, so faces side by side do not blink together. */
  seed?: string;
}) {
  const notch = `dbx-notch-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const outline = outlineOf(shape);
  const now: BotState = state ?? (working ? 'work' : 'idle');
  const motion = now === 'idle' && still ? '' : (styles[now] ?? '');
  const colour = now === 'stuck' ? STUCK_GREY : fill;
  // 0-4.7s into the cycle, from the name: the same bot always starts at the
  // same point, and two bots rarely at the same one.
  let hash = 0;
  for (const ch of seed) hash = (hash * 31 + ch.charCodeAt(0)) % 997;
  const delay = `${-((hash % 48) / 10)}s`;
  const eyeY = EYE_Y[outline] ?? 7;
  return (
    <svg
      viewBox="0 0 20 20"
      width={size}
      height={size}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={`${styles.face} ${motion}`}
      data-state={now}
      data-outline={outline}
      data-still={motion ? undefined : 'true'}
      data-working={now === 'work' ? 'true' : undefined}
      style={{ flex: 'none', display: 'block', overflow: 'visible', ['--dbx-face-delay' as string]: delay }}
    >
      <defs>
        <clipPath id={notch}><path d={NOTCH} /></clipPath>
      </defs>
      {/* Data going in at the notch while it works, or bouncing off it. */}
      <circle className={styles.input} cx="-1.5" cy="10" r="1.6" fill={colour} />
      <g className={styles.body}>
        <g className={styles.fill} fill={colour} data-part="body">
          <g clipPath={`url(#${notch})`}>{OUTLINES[outline]}</g>
          <path d={POINT} />
        </g>
        <g className={styles.look}>
          {[5, 10].map((x) => (
            <rect key={x} className={styles.eye} x={x} y={eyeY} width="3" height="6" rx="1.5" fill={now === 'draft' ? colour : '#FFFFFF'} />
          ))}
        </g>
      </g>
      {/* An unread finding: a dot at the top right, pulsing for an alert. */}
      <circle className={styles.ring} cx="18" cy="2.5" r="2.8" />
      <circle className={styles.dot} cx="18" cy="2.5" r="3" />
    </svg>
  );
}

/** A bot's face. A Team Bot is DecisionBox's own, so it is blue; a bot
 *  without a name yet is drawn as being created. */
export function BotAvatar({ name, color, shape, size = 32, working = false, state, team = false, still = false }: {
  name?: string;
  color?: string;
  shape?: string;
  size?: number;
  working?: boolean;
  state?: BotState;
  /** One of the project's Team Bots. */
  team?: boolean;
  /** In a list: still unless it is doing something. */
  still?: boolean;
}) {
  return (
    <Face
      shape={shape}
      fill={colorOf(color, team)}
      size={size}
      working={working}
      state={state ?? (name === '' ? 'draft' : undefined)}
      still={still}
      seed={name}
    />
  );
}

/** The Assistant's face. */
export function AssistantAvatar({ size = 32, working = false, still = false }: { size?: number; working?: boolean; still?: boolean }) {
  return <Face shape={ASSISTANT_FACE.shape} fill={ASSISTANT_FACE.fill} size={size} working={working} still={still} seed="assistant" />;
}
