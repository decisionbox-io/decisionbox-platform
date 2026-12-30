// The business view's root (#519) — a second, read-only UI under /b that
// mirrors the mobile client, for a reader who wants what a project found
// rather than how it is set up.
//
// ENTERPRISE-ONLY BY CONSTRUCTION, not by a flag. docker/Dockerfile.dashboard
// builds the community dashboard and copies this overlay over it; community
// has no files under app/b, so a community build does not contain the business
// view at all. Nothing ships in the public repo and there is no client-side
// gate to flip. Cloud comes free: its tenant image layers community →
// enterprise → cloud and only ever deploys the enterprise dashboard.
//
// A server component, for two reasons: the active project comes from a cookie,
// and so does the light/dark choice — read here, both are already right in the
// first paint, with no script to run before it and nothing to flash.

import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { Schibsted_Grotesk } from 'next/font/google';
import { BusinessProvider } from '@/components/business/BusinessProvider';
import { BusinessThemeProvider } from '@/components/business/BusinessTheme';
import BusinessShell from '@/components/business/BusinessShell';
import { readBusinessProjectId } from '@/lib/business/project-store';
import { readTheme } from '@/lib/business/theme';
import '@/styles/business.css';

// The website's headline face, for this view's headings (business.css).
// Body text stays DM Sans, which the root layout loads.
const schibsted = Schibsted_Grotesk({
  subsets: ['latin'],
  weight: ['500', '600'],
  variable: '--font-schibsted',
});

export const metadata: Metadata = {
  title: 'DecisionBox',
  description: 'What changed, what needs attention, and what to do about it.',
};

export default async function BusinessLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  const projectId = readBusinessProjectId(jar);
  return (
    // `display: contents`: the wrapper only carries the font variable down to
    // the shell, and adds no box of its own to the layout.
    <div className={schibsted.variable} style={{ display: 'contents' }}>
      <BusinessProvider initialProjectId={projectId}>
        <BusinessThemeProvider initial={readTheme(jar)}>
          <BusinessShell>{children}</BusinessShell>
        </BusinessThemeProvider>
      </BusinessProvider>
    </div>
  );
}
