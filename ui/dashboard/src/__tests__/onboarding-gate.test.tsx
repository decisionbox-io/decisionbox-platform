/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { OnboardingGate, projectIdFromPath } from '@/components/onboarding/OnboardingGate';
import { MISSING, userProfileApi, type Profile } from '@/lib/user-profile-api';

jest.mock('@/lib/user-profile-api', () => {
  const actual = jest.requireActual('@/lib/user-profile-api');
  return {
    ...actual,
    userProfileApi: {
      get: jest.fn(),
      calibration: jest.fn(),
      skip: jest.fn(),
      saveAnswers: jest.fn(),
      savePicks: jest.fn(),
      draft: jest.fn(),
      accept: jest.fn(),
    },
  };
});

let pathname = '/';
jest.mock('next/navigation', () => ({
  usePathname: () => pathname,
}));

const mGet = userProfileApi.get as jest.Mock;
const mCalibration = userProfileApi.calibration as jest.Mock;

function profile(over: Partial<Profile> = {}): Profile {
  return {
    subject: 'alice',
    scope: 'person',
    status: 'none',
    schema_version: 1,
    stated: {},
    created_at: '2026-11-28T00:00:00Z',
    updated_at: '2026-11-28T00:00:00Z',
    stale: false,
    onboarding: { calibration_offer_pending: false },
    ...over,
  };
}

function renderGate() {
  return render(
    <MantineProvider>
      <OnboardingGate />
    </MantineProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  pathname = '/';
});

describe('OnboardingGate — when it stays silent', () => {
  it('renders nothing when the endpoint is missing (version skew)', async () => {
    // Not "the feature is off": there is no off. An older API, or a cloud
    // image built before the plugin shipped.
    mGet.mockResolvedValue(MISSING);
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('renders nothing for an accepted profile', async () => {
    mGet.mockResolvedValue(profile({ status: 'accepted' }));
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('renders nothing for a skipped profile', async () => {
    // This is what makes "is not asked again on every visit" true.
    mGet.mockResolvedValue(profile({ status: 'skipped' }));
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('renders nothing when the request fails, rather than walling the product', async () => {
    mGet.mockRejectedValue(new Error('mongo down'));
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('spends exactly one request per page load', async () => {
    mGet.mockResolvedValue(profile({ status: 'accepted' }));
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalledTimes(1));
    expect(mCalibration).not.toHaveBeenCalled();
  });
});

describe('OnboardingGate — when it opens', () => {
  it('opens for a person with no profile', async () => {
    mGet.mockResolvedValue(profile({ status: 'none' }));
    renderGate();
    expect(await screen.findByTestId('onboarding-modal')).toBeInTheDocument();
    expect(screen.getByText('Welcome to DecisionBox')).toBeInTheDocument();
  });

  it('offers to finish a resumed draft, with the answers still in the fields', async () => {
    // Closing the tab mid-flow leaves `pending`. Bounded, because one click
    // on "Not now" ends it for good.
    mGet.mockResolvedValue(
      profile({ status: 'pending', stated: { role_title: 'Head of Supply Chain' } }),
    );
    renderGate();
    expect(await screen.findByText('Finish setting up your profile')).toBeInTheDocument();
    expect(screen.getByTestId('role-title')).toHaveValue('Head of Supply Chain');
  });

  it('uses the deployment copy for the shared anonymous record', async () => {
    // Different text, not softer text: the UI must not promise a personal
    // profile it cannot keep.
    mGet.mockResolvedValue(profile({ scope: 'deployment', subject: 'anonymous' }));
    renderGate();
    expect(await screen.findByText('Set up this deployment')).toBeInTheDocument();
    expect(screen.getByText(/everyone using this deployment shares one profile/i)).toBeInTheDocument();
    expect(screen.queryByText(/what matters to you/i)).not.toBeInTheDocument();
  });

  it('uses the personal copy for a real principal', async () => {
    mGet.mockResolvedValue(profile({ scope: 'person' }));
    renderGate();
    await screen.findByTestId('onboarding-modal');
    expect(screen.getByText(/lead with what matters to you/i)).toBeInTheDocument();
    expect(screen.queryByText(/everyone here shares one profile/i)).not.toBeInTheDocument();
  });
});

describe('OnboardingGate — the deferred calibration offer', () => {
  const owed = profile({
    status: 'accepted',
    onboarding: { calibration_offer_pending: true },
  });

  it('does not fire outside a project route', async () => {
    // Spending a calibration request from every page load would be waste on
    // every deployment where the answer is "nothing yet".
    pathname = '/domain-packs';
    mGet.mockResolvedValue(owed);
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(mCalibration).not.toHaveBeenCalled();
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('fires on a project route and offers step 2 alone', async () => {
    pathname = '/projects/p1/insights';
    mGet.mockResolvedValue(owed);
    mCalibration.mockResolvedValue({
      available: true,
      project_id: 'p1',
      project_name: 'Acme',
      offered: { insights: [{ id: 'i1', label: 'Margin fell in the north', area: 'margin' }] },
    });
    renderGate();
    expect(await screen.findByTestId('onboarding-modal')).toBeInTheDocument();
    expect(screen.getByText('One more thing')).toBeInTheDocument();
    expect(mCalibration).toHaveBeenCalledWith('p1');
    // It is the step, not the whole flow: no "About you" stepper.
    expect(screen.queryByText('About you')).not.toBeInTheDocument();
    expect(screen.getByText('Margin fell in the north')).toBeInTheDocument();
  });

  it('stays silent when the project still has nothing to show', async () => {
    pathname = '/projects/p1';
    mGet.mockResolvedValue(owed);
    mCalibration.mockResolvedValue({ available: false, reason: 'no_completed_run', offered: {} });
    renderGate();
    await waitFor(() => expect(mCalibration).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('stays silent when the calibration request fails', async () => {
    pathname = '/projects/p1';
    mGet.mockResolvedValue(owed);
    mCalibration.mockRejectedValue(new Error('boom'));
    renderGate();
    await waitFor(() => expect(mCalibration).toHaveBeenCalled());
    expect(screen.queryByTestId('onboarding-modal')).not.toBeInTheDocument();
  });

  it('does not fire for a profile that does not owe the step', async () => {
    pathname = '/projects/p1';
    mGet.mockResolvedValue(profile({ status: 'accepted' }));
    renderGate();
    await waitFor(() => expect(mGet).toHaveBeenCalled());
    expect(mCalibration).not.toHaveBeenCalled();
  });
});

describe('projectIdFromPath', () => {
  it('reads the id out of a project route', () => {
    expect(projectIdFromPath('/projects/507f1f77bcf86cd799439011')).toBe('507f1f77bcf86cd799439011');
    expect(projectIdFromPath('/projects/p1/insights')).toBe('p1');
  });

  it('is undefined off a project route', () => {
    for (const p of ['/', '/domain-packs', '/settings/profile', '/projects', null]) {
      expect(projectIdFromPath(p)).toBeUndefined();
    }
  });
});
