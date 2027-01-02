import SettingsFrame from '@/components/business/settings/SettingsFrame';

// Settings (24 Dec 2026): the frame, its links and the admin gate are in
// SettingsFrame; the pages under it are the full view's own.
export default function BusinessSettingsLayout({ children }: { children: React.ReactNode }) {
  return <SettingsFrame>{children}</SettingsFrame>;
}
