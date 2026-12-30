import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { ColorSchemeScript, MantineProvider, createTheme } from '@mantine/core';
import { Notifications } from '@mantine/notifications';
import { DM_Sans } from 'next/font/google';
import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import '@mantine/dates/styles.css';
import AuthProvider from '@/components/providers/AuthProvider';
import { CapabilitiesProvider } from '@/components/providers/CapabilitiesProvider';
import { PermissionProvider } from '@/components/PermissionProvider';
import '@/styles/tokens.css';
import { ViewModeProvider } from '@/components/business/ViewModeProvider';
import { hasChosenViewMode, readViewMode } from '@/lib/business/view-mode';
import { ChatDrawerProvider } from '@/components/ask/ChatDrawerProvider';
import ChatDrawer from '@/components/ask/ChatDrawer';
import ChatLauncher from '@/components/ask/ChatLauncher';
import OnboardingGate from '@/components/onboarding/OnboardingGate';
import UsageTracker from '@/components/usage/UsageTracker';
import AskPanelReporter from '@/components/usage/AskPanelReporter';
import RunningDiscoveryBanner from '@/components/RunningDiscoveryBanner';

const dmSans = DM_Sans({
  subsets: ['latin'],
  variable: '--font-dm-sans',
});

const theme = createTheme({
  fontFamily: 'var(--font-dm-sans), -apple-system, BlinkMacSystemFont, sans-serif',
  headings: {
    fontFamily: 'var(--font-dm-sans), -apple-system, BlinkMacSystemFont, sans-serif',
  },
  primaryColor: 'dark',
  defaultRadius: 'md',
  components: {
    Badge: {
      defaultProps: {
        variant: 'light',
      },
    },
  },
});

export const metadata: Metadata = {
  title: 'DecisionBox',
  description: 'AI-powered data discovery platform',
};

// Reading the mode cookie here is what makes the business view's first paint
// correct (#519): the full view's shell gets the answer synchronously, during
// SSR, instead of discovering it after hydration and flashing the wrong UI.
// It also opts every page out of static rendering — which changes nothing in
// practice, since every page in this dashboard is a client component with
// client-side data fetching and the middleware already runs per request.
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const jar = await cookies();
  const viewMode = readViewMode(jar);
  return (
    <html lang="en" className={dmSans.variable} suppressHydrationWarning>
      <head>
        <ColorSchemeScript />
      </head>
      <body>
        <AuthProvider>
          <MantineProvider theme={theme}>
            <Notifications position="top-right" />
            <CapabilitiesProvider>
              {/* Active time for the admin Usage page (#539) — every page,
                  full view and business view alike. Renders nothing. */}
              <UsageTracker />
              {/* While a discovery runs in any project the reader can see:
                  a small notice, top centre, on every page. */}
              <RunningDiscoveryBanner />
              <PermissionProvider>
                <ViewModeProvider mode={viewMode} chosen={hasChosenViewMode(jar)}>
                  <ChatDrawerProvider>
                    {children}
                    {/* The global Ask drawer belongs to the full view. On
                        cloud a business-mode reader can sit at a
                        /projects/… URL while the shell shows the business
                        explanation, and the launcher matches that URL — it
                        would open a panel that applies proposals and uploads
                        style references, inside a view that makes no writes
                        (#519). The business view has its own Chats. */}
                    {viewMode === 'full' && (
                      <>
                        <ChatDrawer />
                        <ChatLauncher />
                        <AskPanelReporter />
                      </>
                    )}
                    {/* First-run onboarding. Mounted here so it is
                        available on every page without any page knowing
                        about it; it renders nothing unless the caller
                        actually has onboarding owed — see OnboardingGate
                        for the cases where it stays silent. The business
                        view asks with a card on its Home instead, and has
                        its own profile page (#555). */}
                    <OnboardingGate />
                  </ChatDrawerProvider>
                </ViewModeProvider>
              </PermissionProvider>
            </CapabilitiesProvider>
          </MantineProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
