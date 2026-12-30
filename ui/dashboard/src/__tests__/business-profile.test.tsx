/**
 * @jest-environment jsdom
 */

/**
 * The profile in the business view (#555): its page — the three steps in the
 * business view's own controls, the settled profile read back, Change,
 * Delete, the deferred step-2 offer — the Settings row, the card on Home, and
 * the full view's modal staying out of /b.
 */

import '@testing-library/jest-dom';
import { useState } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import ProfilePage from '@/app/b/profile/page';
import { ProfileEntry } from '@/components/business/ProfileEntry';
import { ProfilePrompt } from '@/components/business/profile/ProfilePrompt';
import { BANNER_QUIET_MS, ProfileBanner, closedRecently } from '@/components/business/profile/ProfileBanner';
import { ChipsInput } from '@/components/business/profile/ChipsInput';
import { OnboardingGate } from '@/components/onboarding/OnboardingGate';
import { businessDestination } from '@/lib/business/routes';
import { MISSING, type CalibrationSet, type Profile } from '@/lib/user-profile-api';

const replace = jest.fn();
let mockPath = '/b/profile';
let mockSearch = '';
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace }),
  usePathname: () => mockPath,
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock('@/components/business/BusinessProvider', () => ({
  useBusiness: () => ({ projectId: 'p1', signedIn: true, isAnonymous: false, me: { sub: 'u1' } }),
}));

const api = {
  get: jest.fn(),
  saveAnswers: jest.fn(),
  calibration: jest.fn(),
  savePicks: jest.fn(),
  draft: jest.fn(),
  accept: jest.fn(),
  skip: jest.fn(),
  remove: jest.fn(),
};
jest.mock('@/lib/user-profile-api', () => {
  const actual = jest.requireActual('@/lib/user-profile-api');
  return {
    ...actual,
    userProfileApi: new Proxy({}, { get: (_t, k: string) => (...a: unknown[]) => (api as Record<string, jest.Mock>)[k](...a) }),
  };
});

function profile(over: Partial<Profile> = {}): Profile {
  return {
    subject: 'u1',
    scope: 'person',
    status: 'none',
    schema_version: 1,
    stated: {},
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    stale: false,
    onboarding: { calibration_offer_pending: false },
    ...over,
  };
}

const offered: CalibrationSet = {
  available: true,
  project_id: 'p1',
  project_name: 'Demo shop',
  offered: {
    insights: [{ id: 'i1', label: 'Late deliveries rose in one region' }],
    recommendations: [{ id: 'r1', label: 'Move stock closer to that region' }],
    ask_questions: ['Which carriers are slowest?'],
  },
};

/** Lets a resolved request land before asserting that it changed nothing. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

const written = (summary: string, extra: Partial<Profile> = {}) =>
  profile({
    status: 'pending',
    stated: { role_title: 'Head of Operations' },
    derived: { summary, tags: ['delivery'], layer: 'x', provider: 'bedrock', model: 'm', prompt_version: 1, generated_at: '', input_tokens: 0, output_tokens: 0, fingerprint: 'f' },
    ...extra,
  });

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
  replace.mockReset();
  mockPath = '/b/profile';
  mockSearch = '';
});

describe('the profile page', () => {
  it('walks the three steps, writing in order, then reads the profile back', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue(profile());
    api.saveAnswers.mockResolvedValue(profile({ status: 'pending' }));
    api.calibration.mockResolvedValue(offered);
    api.savePicks.mockResolvedValue(profile({ status: 'pending' }));
    api.draft.mockResolvedValue(written('Runs delivery operations.'));
    api.accept.mockImplementation(async (body: { summary: string; tags: string[] }) =>
      written(body.summary, { status: 'accepted', derived: { ...written('').derived!, summary: body.summary, tags: body.tags } }),
    );

    render(<ProfilePage />);
    expect(await screen.findByText('Tell us about your work')).toBeInTheDocument();

    await user.type(screen.getByTestId('b-profile-role'), 'Head of Operations');
    await user.type(screen.getByLabelText('Areas you work in'), 'delivery, stock,');
    await user.click(screen.getByTestId('b-profile-detail-brief'));
    await user.click(screen.getByTestId('b-profile-next'));

    await waitFor(() => expect(api.saveAnswers).toHaveBeenCalled());
    expect(api.saveAnswers.mock.calls[0][0]).toMatchObject({ role_title: 'Head of Operations', areas: ['delivery', 'stock'], detail_level: 'brief' });
    // Step 2 is built for the project being looked at.
    expect(api.calibration).toHaveBeenCalledWith('p1');

    expect(await screen.findByText('Late deliveries rose in one region')).toBeInTheDocument();
    expect(screen.getByTestId('b-profile-progress')).toHaveTextContent('0 of 3');
    await user.click(screen.getByTestId('b-verdict-insight-i1-relevant'));
    expect(screen.getByTestId('b-verdict-insight-i1-relevant')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('b-profile-progress')).toHaveTextContent('1 of 3');
    // Writing the summary takes a model call: it says so while it waits.
    let release: () => void = () => {};
    api.draft.mockImplementationOnce(() => new Promise((r) => { release = () => r(written('Runs delivery operations.')); }));
    await user.click(screen.getByTestId('b-profile-next'));
    expect(await screen.findByTestId('b-profile-working')).toHaveTextContent('Writing your profile…');
    expect(screen.getByTestId('b-profile-next')).toBeDisabled();
    expect(screen.getByTestId('b-profile-next')).toHaveAttribute('aria-busy', 'true');
    release();

    await waitFor(() => expect(api.draft).toHaveBeenCalled());
    expect(api.savePicks).toHaveBeenCalledWith([{ kind: 'insight', ref: 'i1', verdict: 'relevant' }]);
    expect(api.savePicks.mock.invocationCallOrder[0]).toBeLessThan(api.draft.mock.invocationCallOrder[0]);

    const summary = await screen.findByTestId('b-profile-summary');
    expect(summary).toHaveValue('Runs delivery operations.');
    expect(screen.queryByTestId('b-profile-working')).not.toBeInTheDocument();
    // Which model wrote it is not the reader's business.
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();
    await user.clear(summary);
    await user.type(summary, 'Runs delivery and stock.');
    await user.click(screen.getByTestId('b-profile-finish'));

    await waitFor(() => expect(api.accept).toHaveBeenCalledWith({ summary: 'Runs delivery and stock.', tags: ['delivery'] }));
    expect(await screen.findByTestId('b-profile-saved')).toHaveTextContent('Profile saved.');
    expect(screen.getByTestId('b-profile-summary-text')).toHaveTextContent('Runs delivery and stock.');
  });

  it('skips step 2 when there is nothing real to calibrate against', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue(profile());
    api.saveAnswers.mockResolvedValue(profile({ status: 'pending' }));
    api.calibration.mockResolvedValue({ available: false, reason: 'no_completed_run', offered: {} });
    api.draft.mockResolvedValue(written('', { derived: { ...written('').derived!, summary: '', unavailable: 'not_configured' } }));

    render(<ProfilePage />);
    await user.click(await screen.findByTestId('b-profile-next'));

    expect(await screen.findByTestId('b-profile-summary')).toBeInTheDocument();
    expect(api.draft).toHaveBeenCalled();
    expect(api.savePicks).not.toHaveBeenCalled();
    expect(screen.getByTestId('b-profile-unavailable')).toHaveTextContent('no language model is configured');
  });

  it('reads a settled profile back, and Change opens the steps with a way out', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue(written('Runs delivery operations.', { status: 'accepted', stated: { role_title: 'Head of Operations', metrics: ['on-time rate'], language: 'English' } }));

    render(<ProfilePage />);
    const view = await screen.findByTestId('b-profile-view');
    expect(within(view).getByTestId('b-profile-summary-text')).toHaveTextContent('Runs delivery operations.');
    expect(view).toHaveTextContent('on-time rate');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Head of Operations');
    // Reading it costs nothing: no calibration set is built for a page view.
    expect(api.calibration).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('b-profile-change'));
    expect(screen.getByTestId('b-profile-role')).toHaveValue('Head of Operations');
    // A settled profile can jump straight to its summary.
    expect(screen.getByTestId('b-profile-step-2')).toBeInTheDocument();
    await user.click(screen.getByTestId('b-profile-cancel'));
    expect(screen.getByTestId('b-profile-view')).toBeInTheDocument();
  });

  it('deletes only after the confirm', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValueOnce(written('Runs delivery operations.', { status: 'accepted' })).mockResolvedValue(profile());
    api.remove.mockResolvedValue(undefined);

    render(<ProfilePage />);
    await user.click(await screen.findByTestId('b-profile-delete'));
    expect(api.remove).not.toHaveBeenCalled();
    await user.click(within(screen.getByTestId('b-confirm')).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(api.remove).toHaveBeenCalled());
    expect(await screen.findByText('Tell us about your work')).toBeInTheDocument();
    expect(screen.queryByTestId('b-profile-delete')).not.toBeInTheDocument();
  });

  it('says so on an API without profiles', async () => {
    api.get.mockResolvedValue(MISSING);
    render(<ProfilePage />);
    expect(await screen.findByTestId('b-profile-missing')).toBeInTheDocument();
  });

  it('offers step 2 alone from Home, and saves it against the accepted profile', async () => {
    const user = userEvent.setup();
    mockSearch = 'calibrate=1';
    const accepted = written('Runs delivery operations.', { status: 'accepted', onboarding: { calibration_offer_pending: true } });
    api.get.mockResolvedValue(accepted);
    api.calibration.mockResolvedValue(offered);
    api.savePicks.mockResolvedValue(accepted);
    api.draft.mockResolvedValue(accepted);
    api.accept.mockResolvedValue({ ...accepted, onboarding: { calibration_offer_pending: false } });

    render(<ProfilePage />);
    await user.click(await screen.findByTestId('b-verdict-recommendation-r1-not_my_area'));
    await user.click(screen.getByTestId('b-profile-finish'));

    await waitFor(() => expect(api.accept).toHaveBeenCalledWith({}));
    expect(api.savePicks).toHaveBeenCalledWith([{ kind: 'recommendation', ref: 'r1', verdict: 'not_my_area' }]);
    expect(replace).toHaveBeenCalledWith('/b/profile');
    expect(await screen.findByTestId('b-profile-view')).toBeInTheDocument();
  });
});

describe('the Settings row', () => {
  it('says where the profile stands and leads to its page', async () => {
    api.get.mockResolvedValue(profile({ status: 'accepted' }));
    render(<ProfileEntry />);
    const row = await screen.findByTestId('b-settings-profile');
    expect(row).toHaveAttribute('href', '/b/profile');
    await waitFor(() => expect(row).toHaveTextContent('Set up. The Assistant and your bots use it'));
  });

  it('is not there on an API without profiles', async () => {
    api.get.mockResolvedValue(MISSING);
    render(<ProfileEntry />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('b-settings-profile')).not.toBeInTheDocument());
  });
});

describe('the banner', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockPath = '/b/insights';
  });

  it.each(['none', 'pending', 'skipped'] as const)('shows while the profile is %s, and leads to its page', async (status) => {
    api.get.mockResolvedValue(profile({ status }));
    render(<ProfileBanner />);
    expect(await screen.findByTestId('b-profile-banner')).toHaveTextContent("Your profile isn't set up");
    expect(screen.getByTestId('b-profile-banner-open')).toHaveAttribute('href', '/b/profile');
  });

  it.each([
    ['a settled profile', () => profile({ status: 'accepted' })],
    ['an API without profiles', () => MISSING],
  ])('is not there for %s', async (_name, answer) => {
    api.get.mockResolvedValue(answer());
    render(<ProfileBanner />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await settle();
    expect(screen.queryByTestId('b-profile-banner')).not.toBeInTheDocument();
  });

  it('is not on the profile page itself', async () => {
    mockPath = '/b/profile';
    api.get.mockResolvedValue(profile());
    render(<ProfileBanner />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await settle();
    expect(screen.queryByTestId('b-profile-banner')).not.toBeInTheDocument();
  });

  it('closes, records Not now for a profile never started, and stays away for a week', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue(profile());
    api.skip.mockResolvedValue(profile({ status: 'skipped' }));
    const { unmount } = render(<ProfileBanner />);
    await user.click(await screen.findByTestId('b-profile-banner-close'));

    expect(screen.queryByTestId('b-profile-banner')).not.toBeInTheDocument();
    expect(api.skip).toHaveBeenCalledTimes(1);
    expect(closedRecently('u1')).toBe(true);
    unmount();

    // Coming back within the week: still away.
    api.get.mockResolvedValue(profile({ status: 'skipped' }));
    render(<ProfileBanner />);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    await settle();
    expect(screen.queryByTestId('b-profile-banner')).not.toBeInTheDocument();
  });

  it('comes back after a week, and closing a put-off profile writes nothing more', async () => {
    const user = userEvent.setup();
    window.localStorage.setItem('dbx_b_profile_banner_closed:u1', String(Date.now() - BANNER_QUIET_MS - 60_000));
    api.get.mockResolvedValue(profile({ status: 'skipped' }));
    render(<ProfileBanner />);
    await user.click(await screen.findByTestId('b-profile-banner-close'));
    expect(api.skip).not.toHaveBeenCalled();
    expect(screen.queryByTestId('b-profile-banner')).not.toBeInTheDocument();
  });

  it("is one person's close, not the browser's", () => {
    window.localStorage.setItem('dbx_b_profile_banner_closed:someone-else', String(Date.now()));
    expect(closedRecently('u1')).toBe(false);
  });
});

describe('the card on Home', () => {
  it('is only the step-2 offer now — no profile at all is the banner', async () => {
    for (const status of ['none', 'pending', 'accepted', 'skipped'] as const) {
      api.get.mockResolvedValue(profile({ status }));
      const { unmount } = render(<ProfilePrompt projectId="p1" />);
      await waitFor(() => expect(api.get).toHaveBeenCalled());
      await settle();
      expect(screen.queryByTestId('b-profile-prompt')).not.toBeInTheDocument();
      unmount();
    }
    expect(api.calibration).not.toHaveBeenCalled();
  });

  it('offers the step a profile was owed once there is analysis to show, without writing on Not now', async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue(profile({ status: 'accepted', onboarding: { calibration_offer_pending: true } }));
    api.calibration.mockResolvedValue(offered);
    render(<ProfilePrompt projectId="p1" />);

    expect(await screen.findByText('One more thing')).toBeInTheDocument();
    expect(api.calibration).toHaveBeenCalledWith('p1');
    expect(screen.getByTestId('b-profile-prompt-open')).toHaveAttribute('href', '/b/profile?calibrate=1');
    await user.click(screen.getByTestId('b-profile-prompt-later'));
    expect(api.skip).not.toHaveBeenCalled();
    expect(screen.queryByTestId('b-profile-prompt')).not.toBeInTheDocument();
  });
});

describe('the full view modal', () => {
  it('stays out of the business view, which asks on its Home', async () => {
    mockPath = '/b';
    api.get.mockResolvedValue(profile());
    render(
      <MantineProvider>
        <OnboardingGate />
      </MantineProvider>,
    );
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    await settle();
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('still opens in the full view', async () => {
    mockPath = '/projects';
    api.get.mockResolvedValue(profile());
    render(
      <MantineProvider>
        <OnboardingGate />
      </MantineProvider>,
    );
    expect(await screen.findByText('Welcome to DecisionBox')).toBeInTheDocument();
  });
});

describe('the pieces', () => {
  it('maps the full view profile link to the business page', () => {
    expect(businessDestination('/settings/profile')).toMatchObject({ url: '/b/profile', mapped: true });
  });

  it('takes labels by Enter, by comma and by paste, and Backspace takes the last back', async () => {
    const user = userEvent.setup();
    const changes: string[][] = [];
    function Harness() {
      const [v, setV] = useState<string[]>([]);
      return (
        <ChipsInput
          label="Areas"
          value={v}
          onChange={(n) => {
            changes.push(n);
            setV(n);
          }}
        />
      );
    }
    render(<Harness />);
    const input = screen.getByLabelText('Areas');
    await user.type(input, 'churn{Enter}');
    await user.type(input, 'pricing,');
    await user.click(input);
    await user.paste('margin, Churn, stock');
    await user.type(input, '{Enter}');
    expect(changes.at(-1)).toEqual(['churn', 'pricing', 'margin', 'stock']);
    await user.type(input, '{Backspace}');
    expect(changes.at(-1)).toEqual(['churn', 'pricing', 'margin']);
    await user.click(screen.getByRole('button', { name: 'Remove pricing' }));
    expect(changes.at(-1)).toEqual(['churn', 'margin']);
  });
});
