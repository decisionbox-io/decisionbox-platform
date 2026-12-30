// Naming a saved list (#519).
//
// Ported from the mobile client's `features/lists/lists_api.dart`, including
// the reason: the server's check is `len(name) > maxListNameLen` on a Go
// string, which counts BYTES. For Latin text a character limit agrees, but
// 100 Turkish or CJK characters are 200–300 bytes and would pass a
// character-counting field and then be refused. So this is the check, and it
// counts the same thing the server does.

import { count } from '@/lib/business/format';

/** The longest name the server accepts, in BYTES. */
export const MAX_LIST_NAME_BYTES = 200;

/** Why a list name will not be accepted, or null when it will. */
export function listNameError(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'A list needs a name.';
  if (new TextEncoder().encode(trimmed).length > MAX_LIST_NAME_BYTES) {
    return 'That name is too long. Some characters count as more than one, so try a shorter one.';
  }
  return null;
}

/**
 * Who can see what is saved here. The second half is not a nicety: this
 * deployment signs everyone in as the same user, so these lists are shared
 * whether or not anyone intended them to be.
 */
export function privacyLine({
  saved,
  signedIn,
  isAnonymous,
}: {
  saved: number;
  signedIn: boolean;
  /** The deployment ANSWERED that this caller is anonymous. */
  isAnonymous: boolean;
}): string {
  // Three states, not two. "Shared with everyone" is only true where the
  // deployment said this caller is anonymous; where /me never answered,
  // claiming either is a guess, and both guesses are wrong in a way that
  // matters — one promises privacy, the other denies it.
  if (!signedIn && !isAnonymous) return 'Findings you save appear here.';
  if (signedIn) {
    return saved === 0
      ? 'Only you can see these. Save a finding from its page and it lands here.'
      : `${count(saved)} saved ${saved === 1 ? 'item' : 'items'}, visible only to you.`;
  }
  return saved === 0
    ? 'This deployment signs everyone in as the same user, so these lists are shared with your colleagues. Save a finding from its page and it lands here.'
    : `${count(saved)} saved ${saved === 1 ? 'item' : 'items'}, shared with everyone on this deployment.`;
}
