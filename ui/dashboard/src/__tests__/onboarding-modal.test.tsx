/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import { OnboardingModal } from '@/components/onboarding/OnboardingModal';
import {
  LANGUAGE_OPTIONS,
  userProfileApi,
  type CalibrationSet,
  type Profile,
} from '@/lib/user-profile-api';

jest.mock('@/lib/user-profile-api', () => {
  const actual = jest.requireActual('@/lib/user-profile-api');
  return {
    ...actual,
    userProfileApi: {
      get: jest.fn(),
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
const mSkip = userProfileApi.skip as jest.Mock;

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

const availableSet: CalibrationSet = {
  available: true,
  project_id: 'p1',
  project_name: 'Acme',
  discovery_id: 'd1',
  offered: {
    insights: [{ id: 'i1', label: 'Margin fell in the north', area: 'margin' }],
    recommendations: [{ id: 'r1', label: 'Renegotiate the north contracts', area: 'pricing' }],
    questions: [{ id: 'q1', label: 'Who owns pricing in the north?' }],
    ask_questions: ['Which SKUs slipped last month?'],
  },
};

function renderModal(over: Partial<Parameters<typeof OnboardingModal>[0]> = {}) {
  const onFinished = jest.fn();
  const onDismissed = jest.fn();
  render(
    <MantineProvider>
      <OnboardingModal
        opened
        profile={profile()}
        onFinished={onFinished}
        onDismissed={onDismissed}
        {...over}
      />
    </MantineProvider>,
  );
  return { onFinished, onDismissed };
}

beforeEach(() => {
  jest.clearAllMocks();
  mSaveAnswers.mockResolvedValue(profile({ status: 'pending' }));
  mDraft.mockResolvedValue(profile({ status: 'pending', derived: derived() }));
  mAccept.mockResolvedValue(profile({ status: 'accepted' }));
  mSkip.mockResolvedValue(profile({ status: 'skipped' }));
  mSavePicks.mockResolvedValue(profile({ status: 'pending' }));
});

function derived(over: Record<string, unknown> = {}) {
  return {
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
    ...over,
  } as Profile['derived'];
}

describe('OnboardingModal — the three steps', () => {
  it('walks answers → picks → confirm → accept', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue(availableSet);
    const { onFinished } = renderModal();

    // fireEvent.change rather than user.type: the assertion below is about
    // the value reaching the API, and per-keystroke typing on a
    // React-controlled input can drop a character under CPU contention. The
    // onChange wiring is exercised either way.
    fireEvent.change(screen.getByTestId('role-title'), { target: { value: 'Head of Supply Chain' } });
    await user.click(screen.getByTestId('onboarding-next'));

    await waitFor(() => expect(mSaveAnswers).toHaveBeenCalled());
    expect(mSaveAnswers.mock.calls[0][0].role_title).toBe('Head of Supply Chain');

    // Step 2 shows the real content, by kind.
    expect(await screen.findByText('Margin fell in the north')).toBeInTheDocument();
    expect(screen.getByText('Renegotiate the north contracts')).toBeInTheDocument();
    expect(screen.getByText('Who owns pricing in the north?')).toBeInTheDocument();
    expect(screen.getByText('Which SKUs slipped last month?')).toBeInTheDocument();

    // Answer one of them. Scoped to its own row: every offered item has the
    // same three labels, which is the point of the control.
    await user.click(within(screen.getByTestId('verdict-insight-i1')).getByRole('radio', { name: 'Mine' }));
    await user.click(screen.getByTestId('onboarding-next'));

    await waitFor(() => expect(mSavePicks).toHaveBeenCalled());
    expect(mSavePicks.mock.calls[0][0]).toEqual([
      { kind: 'insight', ref: 'i1', verdict: 'relevant' },
    ]);
    await waitFor(() => expect(mDraft).toHaveBeenCalled());

    // Step 3 shows the generated summary — and not which model wrote it.
    expect(await screen.findByTestId('summary-input')).toHaveValue(
      'Leads supply chain for the north region.',
    );
    expect(screen.queryByText(/Written by/)).not.toBeInTheDocument();

    await user.click(screen.getByTestId('onboarding-finish'));
    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(mAccept.mock.calls[0][0].summary).toBe('Leads supply chain for the north region.');
  });

  it('skips step 2 when there is nothing real to show, and still reaches step 3', async () => {
    // Inventing examples would teach the model and the person the wrong thing,
    // so the step is skipped — but the flow must still complete.
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'no_completed_run', offered: {} });
    mDraft.mockResolvedValue(
      profile({ status: 'pending', derived: derived({ summary: '', unavailable: 'no_project' }) }),
    );
    renderModal();

    await user.click(screen.getByTestId('onboarding-next'));
    await waitFor(() => expect(mDraft).toHaveBeenCalled());
    // Straight to confirm, with the honest explanation in place of a summary.
    expect(await screen.findByTestId('summary-unavailable')).toHaveTextContent(
      /no project to read from/i,
    );
    expect(mSavePicks).not.toHaveBeenCalled();
    expect(screen.getByTestId('onboarding-finish')).toBeInTheDocument();
  });

  it('posts the edited summary and tags, not the generated ones', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'nothing_to_show', offered: {} });
    const { onFinished } = renderModal();
    await user.click(screen.getByTestId('onboarding-next'));

    const box = await screen.findByTestId('summary-input');
    fireEvent.change(box, { target: { value: 'I run finance for the group.' } });
    await user.click(screen.getByTestId('onboarding-finish'));

    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(mAccept.mock.calls[0][0].summary).toBe('I run finance for the group.');
  });

  it('shows the model-returned-nothing case as an explanation, not an error', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'nothing_to_show', offered: {} });
    mDraft.mockResolvedValue(
      profile({ derived: derived({ summary: '', unavailable: 'empty_output' }) }),
    );
    renderModal();
    await user.click(screen.getByTestId('onboarding-next'));
    expect(await screen.findByTestId('summary-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-error')).not.toBeInTheDocument();
  });

  it('surfaces a real failure as an error and does not advance', async () => {
    const user = userEvent.setup();
    mSaveAnswers.mockRejectedValue(new Error('Cannot connect to DecisionBox API.'));
    renderModal();
    await user.click(screen.getByTestId('onboarding-next'));
    expect(await screen.findByTestId('onboarding-error')).toHaveTextContent(/Cannot connect/);
    expect(screen.getByTestId('role-title')).toBeInTheDocument();
  });
});

describe('OnboardingModal — dismissal', () => {
  it('"Not now" on step 1 writes skipped', async () => {
    // Which is what stops the modal reappearing on every visit.
    const user = userEvent.setup();
    const { onDismissed } = renderModal();
    await user.click(screen.getByTestId('onboarding-not-now'));
    await waitFor(() => expect(mSkip).toHaveBeenCalled());
    expect(onDismissed).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped' }));
  });

  it('"Not now" on the confirm step also writes skipped', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'nothing_to_show', offered: {} });
    renderModal();
    await user.click(screen.getByTestId('onboarding-next'));
    await screen.findByTestId('summary-input');
    await user.click(screen.getByTestId('onboarding-not-now'));
    await waitFor(() => expect(mSkip).toHaveBeenCalled());
  });

  it('closes even when the skip write fails', async () => {
    // Refusing to go away would be worse than asking again tomorrow.
    const user = userEvent.setup();
    mSkip.mockRejectedValue(new Error('mongo down'));
    const { onDismissed } = renderModal();
    await user.click(screen.getByTestId('onboarding-not-now'));
    await waitFor(() => expect(onDismissed).toHaveBeenCalled());
  });

  it('the X writes skipped too', async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(screen.getByRole('button', { name: 'Close onboarding' }));
    await waitFor(() => expect(mSkip).toHaveBeenCalled());
  });
});

describe('OnboardingModal — the language picker', () => {
  const languageInput = () =>
    screen.getByRole('textbox', { name: 'Language' }) as HTMLInputElement;

  // Scoped to THIS dropdown. Step 1 carries other comboboxes, and a
  // document-wide option query counts theirs too — which is how this test
  // first "found" 28 languages.
  const languageOptions = () => {
    const id = languageInput().getAttribute('aria-controls');
    const listbox = id ? document.getElementById(id) : null;
    if (!listbox) throw new Error('the language dropdown is not open');
    // hidden: true because Mantine's dropdown portal has no layout in
    // jsdom, so testing-library treats its options as inaccessible. They
    // carry role="option" and are visible in a real browser — the same
    // zero-size-portal trap the Modal root has.
    return within(listbox).getAllByRole('option', { hidden: true });
  };

  it('offers the project settings list, not a two-item one of its own', async () => {
    const user = userEvent.setup();
    renderModal();
    await user.click(languageInput());
    // A listbox of options, which is the point: twenty choices do not belong
    // in a horizontal control.
    const options = languageOptions();
    expect(options.length).toBe(LANGUAGE_OPTIONS.length);
    expect(options.length).toBeGreaterThan(2);
    const labels = options.map((o) => o.textContent);
    expect(labels).toContain('Deutsch (German)');
    expect(labels).toContain('日本語 (Japanese)');
  });

  it('defaults to English and sends the chosen NAME, not a locale tag', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'nothing_to_show', offered: {} });
    renderModal();
    expect(languageInput()).toHaveValue('English');

    await user.click(languageInput());
    const portuguese = languageOptions().find((o) => o.textContent === 'Português (Portuguese)');
    await user.click(portuguese!);
    await user.click(screen.getByTestId('onboarding-next'));

    await waitFor(() => expect(mSaveAnswers).toHaveBeenCalled());
    // "Portuguese" is what the prompt is given and what a project's own
    // output-language setting stores. A tag here would be the drift again.
    expect(mSaveAnswers.mock.calls[0][0]).toMatchObject({ language: 'Portuguese' });
  });

  it('shows a stored language that the list does not carry', () => {
    // The server validates this field structurally, not against an enum, so
    // an off-list answer is legal and must not render as blank.
    renderModal({ profile: profile({ stated: { language: 'Swiss German' } }) });
    expect(languageInput()).toHaveValue('Swiss German');
  });
});

describe('OnboardingModal — the deferred step-2 offer', () => {
  it('records picks against the accepted profile without re-running step 1', async () => {
    const user = userEvent.setup();
    const { onFinished } = renderModal({
      profile: profile({ status: 'accepted', onboarding: { calibration_offer_pending: true } }),
      calibrationOnly: availableSet,
    });
    expect(screen.getByText('One more thing')).toBeInTheDocument();
    expect(screen.queryByTestId('role-title')).not.toBeInTheDocument();

    await user.click(within(screen.getByTestId('verdict-insight-i1')).getByRole('radio', { name: 'Mine' }));
    await user.click(screen.getByTestId('onboarding-finish'));

    await waitFor(() => expect(onFinished).toHaveBeenCalled());
    expect(mSavePicks).toHaveBeenCalled();
    expect(mDraft).toHaveBeenCalled();
    expect(mSaveAnswers).not.toHaveBeenCalled();
  });

  it('"Not now" on the deferred offer does NOT write skipped', async () => {
    // That would un-accept an accepted profile, which the server refuses.
    const user = userEvent.setup();
    const { onDismissed } = renderModal({
      profile: profile({ status: 'accepted' }),
      calibrationOnly: availableSet,
    });
    await user.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(onDismissed).toHaveBeenCalled());
    expect(mSkip).not.toHaveBeenCalled();
  });
});

describe('CalibrationStep content', () => {
  it('shows the unavailable reason in place of invented examples', async () => {
    const user = userEvent.setup();
    mCalibration.mockResolvedValue({ available: false, reason: 'no_completed_run', offered: {} });
    renderModal({ calibrationOnly: { available: false, reason: 'no_completed_run', offered: {} } });
    expect(screen.getByTestId('calibration-unavailable')).toHaveTextContent(
      /No analysis has finished here yet/i,
    );
    await user.click(screen.getByRole('button', { name: 'Not now' }));
  });

  it('renders only the kinds that have content', () => {
    renderModal({
      calibrationOnly: {
        available: true,
        project_name: 'Acme',
        offered: { insights: [{ id: 'i1', label: 'Only an insight' }] },
      },
    });
    expect(screen.getByText('What the last analysis found')).toBeInTheDocument();
    expect(screen.queryByText('What it suggested doing')).not.toBeInTheDocument();
    expect(screen.queryByText('What it is unsure about')).not.toBeInTheDocument();
  });

  it('does not put the analysis area on screen', () => {
    // It is the server's grouping key, not a facet the person answering
    // recognises: it still chooses WHICH five they see, one layer down.
    renderModal({ calibrationOnly: availableSet });
    expect(screen.getByText('Margin fell in the north')).toBeInTheDocument();
    expect(screen.queryByText('margin')).not.toBeInTheDocument();
    expect(screen.queryByText('pricing')).not.toBeInTheDocument();
  });

  it('counts the answers so a long list has a visible end', async () => {
    const user = userEvent.setup();
    renderModal({ calibrationOnly: availableSet });
    const total = (availableSet.offered.insights?.length ?? 0)
      + (availableSet.offered.recommendations?.length ?? 0)
      + (availableSet.offered.questions?.length ?? 0)
      + (availableSet.offered.ask_questions?.length ?? 0);
    expect(screen.getByTestId('calibration-progress-label')).toHaveTextContent(`0 of ${total}`);

    const first = screen.getByTestId('verdict-insight-i1');
    await user.click(within(first).getByText('Mine'));
    await waitFor(() =>
      expect(screen.getByTestId('calibration-progress-label')).toHaveTextContent(`1 of ${total}`));
  });
});
