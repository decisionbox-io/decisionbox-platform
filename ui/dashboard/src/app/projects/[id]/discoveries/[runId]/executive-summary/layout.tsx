// Route-segment layout for the executive-summary page.
//
// Its only job is to host the global newspaper stylesheet so Next.js
// App Router sees the CSS imported from a Server Component
// entrypoint (which is the App Router's contract for global CSS),
// not from the Client Component page.tsx underneath. The print
// stylesheet lives under [data-newspaper] so it doesn't bleed into
// other dashboard pages.

import type { ReactNode } from 'react';
import '@/components/execsummary/newspaper.css';

export default function ExecutiveSummaryLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
