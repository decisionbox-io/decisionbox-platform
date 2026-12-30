'use client';

// The time-of-day greeting, on a page the server renders too (#519).

import { useSyncExternalStore } from 'react';
import { greeting } from '@/lib/business/format';

/** Nothing changes it; the hour is read when React asks. */
const subscribe = () => () => {};

/**
 * "Good morning" / "Good afternoon" / "Good evening" — the READER's time
 * of day, not the server's.
 *
 * The two can be in different parts of the day, and a server render that
 * says "Good evening" under a browser that says "Good morning" is a
 * hydration failure: React throws the subtree away and builds it again.
 * So the server is given the neutral word, and the hour decides on the
 * client. `useSyncExternalStore` is React's own answer to a value that
 * differs between the two — and unlike an effect, it leaves no render in
 * between where the wrong word is on screen.
 */
export function useGreeting(): string {
  return useSyncExternalStore(subscribe, () => greeting(), () => 'Hello');
}
