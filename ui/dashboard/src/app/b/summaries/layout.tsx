// Route-segment layout for the business view's executive summaries.
//
// Its only job is the one the full view's executive-summary layout does:
// host the newspaper's global stylesheet from a Server Component, which is
// the App Router's contract for global CSS — `SummaryReader` underneath is a
// Client Component and cannot import it.
//
// That stylesheet is the document's PRINT behaviour: the section nav is
// hidden, the lead page's 1fr + 320px grid collapses to one column, and
// cards are kept from splitting across pages. The business view rendered the
// same document without it, so ⌘P here produced a web page rather than the
// clean PDF the component was written to produce — including a section nav
// whose active label is reversed out of a background the printer drops.
//
// Everything in it is scoped under [data-newspaper], so it reaches nothing
// else on these screens.
//
// It is the full view's print behaviour, warts and all, which is the point:
// the two screens print the same document, so they should print it the same
// way. Two of those warts are real and are NOT this file's to fix — checked
// under print emulation, the full view does both identically today:
//
//   `break-inside: avoid` is applied to the whole `article`, not only to the
//   cards it was meant for, so a long lead story is pushed off page one
//   rather than paginating;
//
//   the comment there says the lead grid collapses to one column, and the
//   rule only adds a top margin to the aside — `Newspaper.tsx`'s inline
//   `1fr 320px` and its 56px gap survive, so narrow paper squeezes the
//   article into a column.
//
// The first is answered from this view's own print block, with one extra
// class, so the full view keeps printing exactly as it does today. The
// second is not: collapsing the grid means overriding an inline style on a
// renderer the full view shares, which changes what the SHIPPED page prints
// — a bigger thing than this fix, and one to be asked for rather than
// slipped in.
//
// Review pressed further on the pagination: that a tall sidebar card, or a
// sub-story section held whole, can push the row that follows onto the next
// page. The mechanism is real and it is `newspaper.css`'s. What it is not is
// a regression here — the same summary, printed to A4 from this screen, is
// FIVE pages with these rules and five pages with every one of them deleted
// from the page at runtime. Answering it rule by rule for /b alone would
// buy nothing measured and cost the thing this import was for: one document,
// printed the same way from both screens.

import type { ReactNode } from 'react';
import '@/components/execsummary/newspaper.css';

export default function BusinessSummariesLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
