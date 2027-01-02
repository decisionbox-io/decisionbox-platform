import { useCallback, useEffect, useRef, useState } from 'react';
import { api, DomainPack } from '@/lib/api';

// useLatestPackReader re-reads the draft pack, applies the result only if no
// later read has started since, and reports whether what is on screen is still
// known to be current.
//
// Draft review re-reads the pack from three places — when generation finishes,
// after a section regeneration, and after a risk save — and two of those
// overlap readily, because a regeneration spends many seconds in an LLM call
// and the review screen stays live throughout it. Responses therefore land out
// of order, and the OLDER one would win by arriving second.
//
// Which is not merely a stale display. The risk editor seeds each area's entry
// from the pack it was handed, and an entry applies WHOLE — so a mapping-only
// edit made against a pack older than the server's would send an old override
// with it and silently undo a save that had already been accepted, with every
// request involved reporting success.
//
// Two things are needed for that, and only two:
//
//   - a superseded answer is never applied. A monotonic token rather than an
//     abort, because the request is harmless and it is APPLYING it that is
//     wrong; the playbook page's datasource switch guards itself the same way.
//   - while the newest read has not applied, the pack on screen is NOT known
//     to be current, and the editor is frozen. That one condition covers a
//     read still in flight, a read that was superseded, and a read that
//     FAILED — which is the case that two narrower versions of this guard both
//     missed, because a failed read leaves the screen stale with nothing in
//     flight to wait for.
//
// Freezing for those few hundred milliseconds removes the window instead of
// managing it. Retaining the submitted edit as a draft was the other option
// and it is worse: nothing then retires it, so a read carrying someone else's
// newer weight is shadowed by a stale local copy of an edit already saved.
//
// A reviewer left frozen by a read that keeps failing is a visible dead end
// with a reload as its exit, and that is the right way round: the alternative
// is an editable screen that destroys the number it was opened to set.
export function useLatestPackReader(apply: (pack: DomainPack) => void) {
  const seq = useRef(0);
  const [started, setStarted] = useState(0);
  const [applied, setApplied] = useState(0);
  // Held in a ref so the reader identity is stable across renders while still
  // calling the current `apply` — a reader rebuilt on every render would make
  // every effect that depends on it re-run.
  const applyRef = useRef(apply);
  useEffect(() => {
    applyRef.current = apply;
  });

  const read = useCallback(async (slug: string): Promise<boolean> => {
    seq.current += 1;
    const mine = seq.current;
    setStarted(mine);
    const next = await api.getDomainPack(slug);
    if (mine !== seq.current) return false;
    applyRef.current(next);
    setApplied(mine);
    return true;
  }, []);

  // Before the first read there is nothing on screen to be stale: the review
  // surfaces render no editor until a pack has arrived.
  return { read, stale: started !== applied };
}
