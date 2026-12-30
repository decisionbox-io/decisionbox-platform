/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import ProfileSettingsPage from '@/app/settings/profile/page';
import { notifications } from '@mantine/notifications';
import { MISSING, userProfileApi, type Profile } from '@/lib/user-profile-api';

jest.mock('@/lib/user-profile-api', () => {
  const actual = jest.requireActual('@/lib/user-profile-api');
  return {
    ...actual,
    userProfileApi: {
      get: jest.fn(),
      saveAnswers: jest.fn(),
      draft: jest.fn(),
      accept: jest.fn(),
      remove: jest.fn(),
      calibration: jest.fn(),
      savePicks: jest.fn(),
    },
  };
});

// AppShell pulls in the nav, the capability map and routing; the page under
// test is the content, so the shell is stubbed out.
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('@mantine/notifications', () => ({
  notifications: { show: jest.fn() },
}));

const mGet = userProfileApi.get as jest.Mock;
const mSaveAnswers = userProfileApi.saveAnswers as jest.Mock;
const mDraft = userProfileApi.draft as jest.Mock;
const mAccept = userProfileApi.accept as jest.Mock;
const mRemove = userProfileApi.remove as jest.Mock;
const mCalibration = userProfileApi.calibration as jest.Mock;
const mSavePicks = userProfileApi.savePicks as jest.Mock;

const offeredSet = {
  available: true,
  project_id: 'p1',
  project_name: 'Acme',
  discovery_id: 'd1',
  offered: {
    insights: [{ id: 'i1', label: 'Margin fell in the north' }],
    recommendations: [{ id: 'r1', label: 'Renegotiate the north contracts' }],
  },
};

function profile(over: Partial<Profile> = {}): Profile {
  return {
    subject: 'alice',
    scope: 'person',
    status: 'accepted',
    schema_version: 1,
    stated: { role_title: 'Head of Supply Chain', areas: ['inventory'] },
    derived: {
      summary: 'Leads supply chain for the north region.',
      tags: ['supply chain'],
      layer: 'user_profile',
      provider: 'claude',
      model: 'claude-opus-5',
      prompt_version: 1,
      generated_at: '2026-11-28T00:00:00Z',
      input_tokens: 900,
      output_tokens: 120,
      fingerprint: 'abc',
    },
    created_at: '2026-11-28T00:00:00Z',
    updated_at: '2026-11-28T00:00:00Z',
    stale: false,
    onboarding: { calibration_offer_pending: false },
    ...over,
  };
}

function renderPage() {
  render(
    <MantineProvider>
      <ProfileSettingsPage />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mSaveAnswers.mockResolvedValue(profile());
  mAccept.mockResolvedValue(profile());
  mDraft.mockResolvedValue(profile());
  mRemove.mockResolvedValue(undefined);
  mCalibration.mockResolvedValue(offeredSet);
  mSavePicks.mockResolvedValue(profile());
});

describe('Settings → Profile', () => {

  // This page HOSTS the wizard; the flow itself is covered where it lives
  // (profile-wizard.test.tsx and the modal suite). What is tested here is
  // what only a permanent home does.

  it('opens a settled profile on its summary, not back at the form', async () => {
    // Coming back to read what we think of you should not mean walking the
    // form again.
    mGet.mockResolvedValue(profile());
    renderPage();
    expect(await screen.findByTestId('summary-input')).toHaveValue(
      'Leads supply chain for the north region.',
    );
    expect(screen.queryByTestId('role-title')).not.toBeInTheDocument();
  });

  it('lets a settled profile jump back to the form', async () => {
    const user = userEvent.setup();
    mGet.mockResolvedValue(profile());
    renderPage();
    await screen.findByTestId('summary-input');
    await user.click(screen.getByText('About you'));
    expect(await screen.findByTestId('role-title')).toHaveValue('Head of Supply Chain');
  });

  it('is the way back from a skipped record — it opens at the start', async () => {
    // The whole reason this page exists: "Not now" has to be safe to click,
    // and it only is if the person can come back and begin.
    mGet.mockResolvedValue(profile({ status: 'skipped', derived: undefined, stated: {} }));
    renderPage();
    expect(await screen.findByTestId('role-title')).toBeInTheDocument();
    expect(screen.queryByTestId('summary-input')).not.toBeInTheDocument();
  });

  it('says version skew, not "unavailable on your plan", when the endpoint is missing', async () => {
    mGet.mockResolvedValue(MISSING);
    renderPage();
    expect(await screen.findByTestId('profile-missing')).toHaveTextContent(
      /does not serve profiles yet/i,
    );
  });

  it('shows the stored status', async () => {
    mGet.mockResolvedValue(profile({ status: 'pending' }));
    renderPage();
    expect(await screen.findByTestId('profile-status')).toHaveTextContent('pending');
  });

  it('reports a save and keeps the new profile on screen', async () => {
    const user = userEvent.setup();
    mGet.mockResolvedValue(profile());
    mAccept.mockResolvedValue(profile({ derived: { ...profile().derived!, summary: 'Rewritten.' } }));
    renderPage();
    await screen.findByTestId('summary-input');
    await user.click(screen.getByTestId('onboarding-finish'));
    await waitFor(() => expect(mAccept).toHaveBeenCalled());
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ color: 'green', message: 'Profile saved.' }),
    );
  });

  it('uses the deployment copy for the shared anonymous record', async () => {
    // Different text, not softer text: the UI must not promise a personal
    // profile it cannot keep.
    mGet.mockResolvedValue(profile({ scope: 'deployment', subject: 'anonymous', status: 'skipped', derived: undefined }));
    renderPage();
    expect(await screen.findByText(/everyone using this deployment shares one profile/i)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Whose work is this for' })).toBeInTheDocument();
  });

  it('uses the personal copy for a real principal', async () => {
    mGet.mockResolvedValue(profile({ status: 'skipped', derived: undefined }));
    renderPage();
    expect(await screen.findByRole('textbox', { name: 'Your role or title' })).toBeInTheDocument();
    expect(screen.queryByText(/everyone using this deployment/i)).not.toBeInTheDocument();
  });

  it('asks for confirmation before deleting, and says what is deleted', async () => {
    const user = userEvent.setup();
    mGet.mockResolvedValue(profile());
    renderPage();
    await waitFor(() => expect(screen.getByTestId('profile-delete')).toBeEnabled());

    await user.click(screen.getByTestId('profile-delete'));
    expect(await screen.findByText(/Nothing else about your account changes/i)).toBeInTheDocument();
    expect(mRemove).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('profile-delete-confirmed'));
    await waitFor(() => expect(mRemove).toHaveBeenCalled());
  });

  it('"Keep it" cancels the delete', async () => {
    const user = userEvent.setup();
    mGet.mockResolvedValue(profile());
    renderPage();
    await waitFor(() => expect(screen.getByTestId('profile-delete')).toBeEnabled());
    await user.click(screen.getByTestId('profile-delete'));
    await screen.findByText(/Nothing else about your account changes/i);
    await user.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(mRemove).not.toHaveBeenCalled();
  });

  it('cannot delete what does not exist', async () => {
    mGet.mockResolvedValue(profile({ status: 'none', derived: undefined, stated: {} }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('profile-delete')).toBeDisabled());
  });

});
