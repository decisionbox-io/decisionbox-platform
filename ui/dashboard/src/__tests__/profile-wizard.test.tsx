/**
 * @jest-environment jsdom
 */
// ProfileWizard is the ONE profile flow, hosted by the first-run modal and by
// Settings → Profile. The modal suite drives it through its host; this suite
// covers the props only the page passes, and the property that matters most
// after pulling the flow out of two copies: that there is only one copy.
import '@testing-library/jest-dom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { ProfileWizard } from '@/components/onboarding/ProfileWizard';
import { userProfileApi, type CalibrationSet, type Profile } from '@/lib/user-profile-api';

jest.mock('@/lib/user-profile-api', () => {
  const actual = jest.requireActual('@/lib/user-profile-api');
  return {
    ...actual,
    userProfileApi: {
      saveAnswers: jest.fn(),
      calibration: jest.fn(),
      savePicks: jest.fn(),
      draft: jest.fn(),
      accept: jest.fn(),
      skip: jest.fn(),
    },
  };
});

const mSaveAnswers = userProfileApi.saveAnswers as jest.Mock;
const mCalibration = userProfileApi.calibration as jest.Mock;
const mSavePicks = userProfileApi.savePicks as jest.Mock;
const mDraft = userProfileApi.draft as jest.Mock;
const mAccept = userProfileApi.accept as jest.Mock;

const offeredSet: CalibrationSet = {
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
    stated: { role_title: 'Head of Supply Chain' },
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

function renderWizard(over: Partial<Parameters<typeof ProfileWizard>[0]> = {}) {
  const onFinished = jest.fn();
  render(
    <MantineProvider>
      <ProfileWizard profile={profile()} onFinished={onFinished} {...over} />
    </MantineProvider>,
  );
  return { onFinished };
}

beforeEach(() => {
  jest.clearAllMocks();
  mSaveAnswers.mockResolvedValue(profile());
  mCalibration.mockResolvedValue(offeredSet);
  mSavePicks.mockResolvedValue(profile());
  mDraft.mockResolvedValue(profile());
  mAccept.mockResolvedValue(profile());
});

describe('ProfileWizard — one flow, two hosts', () => {
  it('is the only copy of the flow', () => {
    // The two hosts having their own version is what let the settings page
    // accept a profile with an empty summary and never offer step 2. A grep
    // is the only thing that catches a second copy growing back.
    const dir = resolve(__dirname, '../components/onboarding');
    const modal = readFileSync(resolve(dir, 'OnboardingModal.tsx'), 'utf8');
    const page = readFileSync(resolve(__dirname, '../app/settings/profile/page.tsx'), 'utf8');
    for (const [name, src] of [['the modal', modal], ['the settings page', page]] as const) {
      expect(src).toContain('ProfileWizard');
      // Neither host may re-implement the steps or the writes.
      expect(src).not.toContain('<Stepper');
      expect(src).not.toContain('saveAnswers');
      expect(src).not.toContain('savePicks');
      expect(src).not.toContain(`userProfileApi.draft`);
      expect(name).toBeTruthy();
    }
  });

  it('opens where the host says, and only then can the steps be clicked', async () => {
    const user = userEvent.setup();
    renderWizard({ initialStep: 2, allowStepClick: true });
    expect(screen.getByTestId('summary-input')).toHaveValue('Leads supply chain for the north region.');
    await user.click(screen.getByText('About you'));
    expect(await screen.findByTestId('role-title')).toHaveValue('Head of Supply Chain');
  });

  it('does not let the steps be clicked when the host does not allow it', async () => {
    const user = userEvent.setup();
    renderWizard({ initialStep: 2 });
    await user.click(screen.getByText('About you'));
    // Still on the summary: a first run walks the steps in order.
    expect(screen.getByTestId('summary-input')).toBeInTheDocument();
    expect(screen.queryByTestId('role-title')).not.toBeInTheDocument();
  });

  it('builds the calibration set when somebody asks for that step, never on mount', async () => {
    // Building it costs one metered call and creates a draft, so doing it on
    // mount would charge a tenant for a page view and leave a `pending`
    // record that pops the first-run modal everywhere they go next.
    const user = userEvent.setup();
    renderWizard({ initialStep: 2, allowStepClick: true });
    expect(mCalibration).not.toHaveBeenCalled();

    await user.click(screen.getByText('Your area'));
    await waitFor(() => expect(mCalibration).toHaveBeenCalled());
    expect(await screen.findByText('Margin fell in the north')).toBeInTheDocument();
  });

  it('offers a rewrite only where the host asks for one', async () => {
    renderWizard({ initialStep: 2 });
    expect(screen.queryByTestId('profile-regenerate')).not.toBeInTheDocument();
  });

  it('writes the answers before rewriting, so the summary matches the screen', async () => {
    const user = userEvent.setup();
    mDraft.mockResolvedValue(profile({ derived: { ...profile().derived!, summary: 'Rewritten.' } }));
    renderWizard({ initialStep: 2, allowStepClick: true, allowRegenerate: true });

    await user.click(screen.getByText('About you'));
    const role = await screen.findByTestId('role-title');
    await user.clear(role);
    await user.type(role, 'Head of Ops');
    await user.click(screen.getByText('Confirm'));

    await user.click(await screen.findByTestId('profile-regenerate'));
    await waitFor(() => expect(mDraft).toHaveBeenCalled());
    expect(mSaveAnswers).toHaveBeenCalledWith(expect.objectContaining({ role_title: 'Head of Ops' }));
    expect(mSaveAnswers.mock.invocationCallOrder[0])
      .toBeLessThan(mDraft.mock.invocationCallOrder[0]);
    expect(await screen.findByTestId('summary-input')).toHaveValue('Rewritten.');
  });

  it('saves the picks and regenerates on the way to the summary', async () => {
    const user = userEvent.setup();
    renderWizard({ initialStep: 0 });
    await user.click(screen.getByTestId('onboarding-next'));

    const row = await screen.findByTestId('verdict-insight-i1');
    await user.click(within(row).getByText('Mine'));
    await user.click(screen.getByTestId('onboarding-next'));

    await waitFor(() => expect(mDraft).toHaveBeenCalled());
    expect(mSavePicks).toHaveBeenCalledWith([{ kind: 'insight', ref: 'i1', verdict: 'relevant' }]);
    expect(await screen.findByTestId('summary-input')).toBeInTheDocument();
  });

  it('says which kind of rewrite a summary needs', () => {
    // Two different things to tell somebody. Saying "your answers changed"
    // when nothing they wrote has changed is a warning about something that
    // did not happen.
    const { unmount } = render(
      <MantineProvider>
        <ProfileWizard profile={profile({ stale: true })} onFinished={jest.fn()} initialStep={2} />
      </MantineProvider>,
    );
    expect(screen.getByTestId('summary-stale')).toHaveTextContent(/answers changed/i);
    unmount();

    render(
      <MantineProvider>
        <ProfileWizard
          profile={profile({ stale: true, summary_withheld: true })}
          onFinished={jest.fn()}
          initialStep={2}
        />
      </MantineProvider>,
    );
    const note = screen.getByTestId('summary-stale');
    expect(note).toHaveTextContent(/no longer used when we answer you/i);
    expect(note).not.toHaveTextContent(/answers changed/i);
  });

  it('shows the host’s own exit, or a Back button when it has none', async () => {
    const onClick = jest.fn();
    const { unmount } = render(
      <MantineProvider>
        <ProfileWizard
          profile={profile()}
          onFinished={jest.fn()}
          initialStep={2}
          secondary={{ label: 'Not now', onClick, testId: 'onboarding-not-now' }}
        />
      </MantineProvider>,
    );
    expect(screen.getByTestId('onboarding-not-now')).toBeInTheDocument();
    unmount();

    renderWizard({ initialStep: 2 });
    expect(screen.queryByTestId('onboarding-not-now')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
  });
});
