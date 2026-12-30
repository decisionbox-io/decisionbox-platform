'use client';

// Whether a question in the address is still the reader's to ask (#519).
//
// A question (`q`), the project it was typed in (`p`) and the finding a
// chat is anchored to (`seed_*`) belong to the navigation that carried
// them. When the reader picks another project from the switcher, they are
// spent: running that search again answers a different question with the
// same words, and recording it in the new project's history is worse.
//
// WHY THIS IS NOT READ OFF THE ADDRESS. Neither copy of the address can
// say so in time, and they fail in opposite directions:
//
//   `useSearchParams` is React's copy. The switcher opens the new project
//   with a state change, and the shell remounts every screen on it — in
//   the same commit, before Next has processed the history write. A
//   screen seeding itself from React woke up holding the question the
//   reader had just left behind.
//
//   `window.location` is the live one, and a router navigation updates it
//   AFTER rendering the destination. A screen seeding itself from the
//   address woke up holding the question of the page the reader was
//   leaving — the home's ask bar opened a blank chat, and New question
//   from a search sent the search text to Ask.
//
// So the switcher says so directly. One fact, no timing.
import { addressAfterSwitch } from '@/lib/business/routes';

let spent = new Set<string>();
/** An address a screen is navigating TO, not yet the one we are on. */
let pending: string | null = null;

/**
 * An address a screen has asked the router for.
 *
 * `router.replace` is a transition: a reader who submits a search and
 * picks another project before it commits leaves the switcher looking at
 * an address that does not hold the question yet — so nothing is spent,
 * and the navigation lands in the new project still carrying the old
 * one's `p`. Announcing it means the switcher can spend what is coming as
 * well as what is here.
 */
export function announceAddress(search: string): void {
  pending = normalise(search);
}

/** Called by the switcher with the address it is leaving. */
export function spendLinkParams(search: string): void {
  spent = new Set([normalise(search)]);
  if (pending !== null) spent.add(pending);
  pending = null;
}

/**
 * Whether [search] is one of those spent addresses.
 *
 * Idempotent for the same query — a screen may ask during a render React
 * then throws away — and it forgets as soon as the address has moved on,
 * so a link the reader opens later is honoured even if it happens to
 * carry the same words.
 */
export function linkParamsSpent(search: string): boolean {
  const asked = normalise(search);
  // The announced address has arrived, so it is no longer on its way: a
  // switch made later must not spend a search the reader has already
  // run. Left standing, Back to that search restored its address while
  // the screen showed an empty one.
  if (pending !== null && pending === asked) pending = null;
  if (spent.size === 0) return false;
  if (spent.has(asked)) return true;
  spent = new Set();
  return false;
}

// WHO ASKS, AND WHEN. The provider asks (to decide whether `?p=` still
// names the project to open) and so does every screen holding a question
// — in the same render, with the same string, because they all read the
// same `useSearchParams`. That is why the answer above is idempotent for
// one address and only forgets when asked about a DIFFERENT one: the
// provider renders first, and a one-shot answer would leave the screen
// below it acting on parameters the provider had just consumed.

/** For tests: nothing is spent, and nothing is on its way. */
export function forgetSpentLinkParams(): void {
  spent = new Set();
  pending = null;
}

function normalise(search: string): string {
  return new URLSearchParams(search.startsWith('?') ? search.slice(1) : search).toString();
}

/**
 * Change project the one way: spend what the address was carrying, tidy
 * the address, then open it.
 *
 * Both the sidebar's switcher and the home's chooser go through this. They
 * did not, and the chooser's omission showed: picking an accessible
 * project while the address still named a deleted one put the reader
 * straight back on the dead one, because nothing had said the link was
 * spent.
 */
export function changeProject(
  picked: string,
  current: string | null,
  open: (id: string) => void,
  replaceAddress: (to: string) => void,
): void {
  // Picking the project already open changes nothing — and must not spend
  // the question on screen: closing the picker over a search wiped the
  // results while the address still held the query.
  if (picked === current) return;
  spendLinkParams(typeof window === 'undefined' ? '' : window.location.search);
  const address = addressAfterSwitch(picked);
  if (address) {
    // History first, and by hand: `router.replace` is a transition, and
    // the shell remounts every screen on the project change before it
    // lands. See the note at the top of this file.
    window.history.replaceState(null, '', address);
    replaceAddress(address);
  }
  open(picked);
}
