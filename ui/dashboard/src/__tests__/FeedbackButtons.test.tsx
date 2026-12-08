/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MantineProvider } from '@mantine/core';
import FeedbackButtons from '@/components/common/FeedbackButtons';
import { api, MAX_FEEDBACK_COMMENT_LEN, TargetFeedback } from '@/lib/api';

// Only `api` is replaced. The module's real constants are kept, so the test
// asserts the editor is capped at the bound the client actually declares
// rather than at a number copied into the mock.
jest.mock('@/lib/api', () => ({
  ...jest.requireActual('@/lib/api'),
  api: {
    submitFeedback: jest.fn(),
    withdrawFeedback: jest.fn(),
  },
}));

const mockedApi = api as jest.Mocked<typeof api>;

// Whether the reader may rate findings — what the server's feedback.give
// permission (or, without a resolver, the viewer tier) decides.
const mockCan = jest.fn<boolean, [string, string?]>(() => true);
jest.mock('@/components/PermissionProvider', () => ({
  usePermissions: () => ({ can: mockCan }),
}));

function target(over: Partial<TargetFeedback> = {}): TargetFeedback {
  return {
    discovery_id: 'd1',
    target_type: 'insight',
    target_id: 'i1',
    mine: null,
    likes: 0,
    dislikes: 0,
    ...over,
  };
}

function mine(rating: 'like' | 'dislike', comment = '') {
  return { id: 'fb-1', project_id: 'p1', discovery_id: 'd1', user_id: 'alice', target_type: 'insight' as const, target_id: 'i1', rating, comment, created_at: '2026-12-01T00:00:00Z' };
}

function mount(feedback: TargetFeedback | null | undefined, onUpdate?: (fb: TargetFeedback | null) => void) {
  return render(
    <MantineProvider>
      <FeedbackButtons
        projectId="p1"
        discoveryId="d1"
        targetType="insight"
        targetId="i1"
        feedback={feedback}
        onUpdate={onUpdate}
      />
    </MantineProvider>
  );
}

// "Useful" and "Not useful" both contain "useful", so anchor the match.
// A supplementary-plane character: one code point, two UTF-16 units.
const EMOJI = '\u{1F642}';

const upThumb = () => screen.getByRole('button', { name: /^Useful/ });

beforeEach(() => {
  jest.clearAllMocks();
  mockCan.mockImplementation(() => true);
});

describe('FeedbackButtons without feedback.give', () => {
  beforeEach(() => mockCan.mockImplementation(() => false));

  it('asks for the feedback.give permission with the viewer fallback', () => {
    mount(target({ likes: 1 }));
    expect(mockCan).toHaveBeenCalledWith('feedback.give', 'viewer');
  });

  it('shows the tallies but no thumbs to press', () => {
    mount(target({ likes: 3, dislikes: 1 }));
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByLabelText('3 found this useful')).toBeInTheDocument();
    expect(screen.getByLabelText('1 found this not useful')).toBeInTheDocument();
  });

  it('renders nothing for a finding nobody rated', () => {
    mount(undefined);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/found this/)).not.toBeInTheDocument();
  });
});

describe('FeedbackButtons', () => {
  it('renders without looping when the prop is absent', () => {
    // feedbackMap[key] is `undefined` for an unrated finding, which is what
    // every list page passes and what the run page passes for most rows.
    // Normalising only one side of the prop-change comparison made it true on
    // every render, so the state setters re-triggered rendering until React
    // threw "Too many re-renders" and the page went blank.
    mount(undefined);
    expect(screen.getByRole('button', { name: 'Useful' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();
  });

  it('does not loop when an absent prop stays absent across a re-render', () => {
    const { rerender } = mount(undefined);
    for (let i = 0; i < 3; i++) {
      rerender(
        <MantineProvider>
          <FeedbackButtons projectId="p1" discoveryId="d1" targetType="insight" targetId="i1"
            feedback={undefined} />
        </MantineProvider>
      );
    }
    expect(screen.getByRole('button', { name: 'Useful' })).toBeInTheDocument();
  });

  it('follows the prop from absent to present and back', () => {
    const { rerender } = mount(undefined);
    const render = (fb: TargetFeedback | null | undefined) => rerender(
      <MantineProvider>
        <FeedbackButtons projectId="p1" discoveryId="d1" targetType="insight" targetId="i1"
          feedback={fb} />
      </MantineProvider>
    );

    render(target({ mine: mine('like'), likes: 1, dislikes: 0 }));
    expect(screen.getByRole('button', { name: /You marked this useful/ })).toBeInTheDocument();

    render(undefined);
    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();
  });

  it('fills NEITHER thumb when only other readers have rated the finding', () => {
    // The bug #606 is about, from the UI side: eight colleagues liking a
    // finding is not the same fact as you liking it, and the old component
    // could not tell the difference because the API reported one shared
    // rating per finding.
    mount(target({ mine: null, likes: 8, dislikes: 1 }));

    expect(screen.getByRole('button', { name: 'Useful (8)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not useful (1)' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();
  });

  it('shows the totals alongside the thumbs', () => {
    mount(target({ mine: null, likes: 8, dislikes: 1 }));
    expect(screen.getByLabelText('8 found this useful')).toHaveTextContent('8');
    expect(screen.getByLabelText('1 found this not useful')).toHaveTextContent('1');
  });

  it('hides a count that is zero', () => {
    mount(target({ mine: mine('like'), likes: 1, dislikes: 0 }));
    expect(screen.queryByLabelText(/found this not useful/)).not.toBeInTheDocument();
  });

  it('says the rating is YOURS when it is', () => {
    mount(target({ mine: mine('like'), likes: 3, dislikes: 0 }));
    expect(screen.getByRole('button', { name: 'You marked this useful — click to undo' })).toBeInTheDocument();
  });

  it('withdraws your own rating when you click the thumb you chose', async () => {
    const user = userEvent.setup();
    const onUpdate = jest.fn();
    // Three readers liked it; one of them is you. After withdrawing, two.
    mockedApi.withdrawFeedback.mockResolvedValue(target({ mine: null, likes: 2, dislikes: 0 }));
    mount(target({ mine: mine('like'), likes: 3, dislikes: 0 }), onUpdate);

    await user.click(screen.getByRole('button', { name: /You marked this useful/ }));

    await waitFor(() => expect(mockedApi.withdrawFeedback).toHaveBeenCalledWith('d1', {
      target_type: 'insight',
      target_id: 'i1',
    }));
    expect(mockedApi.submitFeedback).not.toHaveBeenCalled();
    // The totals re-render from the response — no refetch.
    await waitFor(() => expect(screen.getByLabelText('2 found this useful')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Useful (2)' })).toBeInTheDocument();
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ mine: null, likes: 2 }));
  });

  it('replaces your rating, rather than withdrawing it, when you click the other thumb', async () => {
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockResolvedValue(target({ mine: mine('dislike'), likes: 0, dislikes: 1 }));
    mount(target({ mine: mine('like'), likes: 1, dislikes: 0 }));

    // Dislike asks for a reason first.
    await user.click(screen.getByRole('button', { name: /Not useful/ }));
    await user.type(screen.getByPlaceholderText(/What was wrong/), 'wrong metric');
    await user.click(screen.getByText('Submit'));

    await waitFor(() => expect(mockedApi.submitFeedback).toHaveBeenCalledWith('d1', {
      project_id: 'p1',
      target_type: 'insight',
      target_id: 'i1',
      rating: 'dislike',
      comment: 'wrong metric',
    }));
    expect(mockedApi.withdrawFeedback).not.toHaveBeenCalled();
  });

  it('submits a like without asking for a comment', async () => {
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockResolvedValue(target({ mine: mine('like'), likes: 1, dislikes: 0 }));
    mount(target());

    await user.click(upThumb());

    await waitFor(() => expect(mockedApi.submitFeedback).toHaveBeenCalledWith('d1', {
      project_id: 'p1',
      target_type: 'insight',
      target_id: 'i1',
      rating: 'like',
      comment: undefined,
    }));
    expect(screen.queryByPlaceholderText(/What was wrong/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /You marked this useful/ })).toBeInTheDocument());
  });

  it('renders the thumbs once feedback arrives after the first paint', async () => {
    // List pages fetch feedback after rendering the rows, so the prop lands
    // late. The thumbs have to follow it.
    const { rerender } = mount(null);
    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();

    rerender(
      <MantineProvider>
        <FeedbackButtons projectId="p1" discoveryId="d1" targetType="insight" targetId="i1"
          feedback={target({ mine: mine('like'), likes: 4, dislikes: 0 })} />
      </MantineProvider>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /You marked this useful/ })).toBeInTheDocument());
    expect(screen.getByLabelText('4 found this useful')).toBeInTheDocument();
  });

  it('keeps the UI unchanged when the write fails', async () => {
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockRejectedValue(new Error('offline'));
    mount(target({ mine: null, likes: 2, dislikes: 0 }));

    await user.click(upThumb());

    await waitFor(() => expect(mockedApi.submitFeedback).toHaveBeenCalled());
    // No optimistic fill: the rating did not land, so it is not shown as ours.
    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('2 found this useful')).toBeInTheDocument();
  });
});

// --- a completed vote outlives a late fetch ---

describe('FeedbackButtons and a late feedback fetch', () => {
  const render = (rerender: (ui: React.ReactElement) => void, fb: TargetFeedback | null | undefined) =>
    rerender(
      <MantineProvider>
        <FeedbackButtons projectId="p1" discoveryId="d1" targetType="insight" targetId="i1"
          feedback={fb} />
      </MantineProvider>
    );

  it('keeps your vote when the response to an earlier GET arrives after it', async () => {
    // The project lists render rows before their per-run feedback requests
    // finish, so a reader who votes quickly gets the older snapshot
    // afterwards. Taking it would unfill the thumb, walk the totals backwards,
    // and make the next click submit again instead of withdrawing.
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockResolvedValue(
      target({ mine: mine('like'), likes: 9, dislikes: 1 })
    );

    const { rerender } = mount(undefined);
    await user.click(screen.getByRole('button', { name: /^Useful/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /You marked this useful/ })).toBeInTheDocument()
    );

    // The in-flight GET lands now, with the state from before the vote.
    render(rerender, target({ mine: null, likes: 8, dislikes: 1 }));

    expect(screen.getByRole('button', { name: /You marked this useful/ })).toBeInTheDocument();
    expect(screen.getByLabelText('9 found this useful')).toBeInTheDocument();
  });

  it('keeps a withdrawal when a late fetch still shows the rating', async () => {
    const user = userEvent.setup();
    mockedApi.withdrawFeedback.mockResolvedValue(
      target({ mine: null, likes: 7, dislikes: 0 })
    );

    const { rerender } = mount(target({ mine: mine('like'), likes: 8, dislikes: 0 }));
    await user.click(screen.getByRole('button', { name: /You marked this useful/ }));
    await waitFor(() => expect(mockedApi.withdrawFeedback).toHaveBeenCalled());

    render(rerender, target({ mine: mine('like'), likes: 8, dislikes: 0 }));

    expect(screen.queryByRole('button', { name: /You marked this/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('7 found this useful')).toBeInTheDocument();
  });

  it('still follows the prop before any vote of yours', () => {
    const { rerender } = mount(undefined);
    render(rerender, target({ mine: null, likes: 4, dislikes: 0 }));
    expect(screen.getByLabelText('4 found this useful')).toBeInTheDocument();
    render(rerender, target({ mine: null, likes: 5, dislikes: 0 }));
    expect(screen.getByLabelText('5 found this useful')).toBeInTheDocument();
  });
});

describe('FeedbackButtons comment length', () => {
  it('caps the comment at the limit the server enforces', async () => {
    // Over the bound the API answers 400 and the component's catch swallows
    // it, so the reader would lose the rating as well as the comment and be
    // told nothing. The editor cannot produce one.
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockResolvedValue(target({ mine: mine('dislike'), likes: 0, dislikes: 1 }));
    mount(target());

    await user.click(screen.getByRole('button', { name: /Not useful/ }));
    const field = screen.getByPlaceholderText(/What was wrong/) as HTMLInputElement;

    // Paste past the limit rather than typing 2001 characters one by one.
    await user.click(field);
    await user.paste('x'.repeat(MAX_FEEDBACK_COMMENT_LEN + 500));
    expect([...field.value].length).toBe(MAX_FEEDBACK_COMMENT_LEN);

    await user.click(screen.getByText('Submit'));
    await waitFor(() => expect(mockedApi.submitFeedback).toHaveBeenCalled());
    const sent = mockedApi.submitFeedback.mock.calls[0][1].comment ?? '';
    expect([...sent].length).toBeLessThanOrEqual(MAX_FEEDBACK_COMMENT_LEN);
  });

  it('counts emoji the way the server does', async () => {
    // An emoji is two UTF-16 units and one code point. A unit-based cap would
    // cut a comment of 1500 emoji to 1000 even though the API accepts it.
    const user = userEvent.setup();
    mockedApi.submitFeedback.mockResolvedValue(target({ mine: mine('dislike'), likes: 0, dislikes: 1 }));
    mount(target());

    await user.click(screen.getByRole('button', { name: /Not useful/ }));
    const field = screen.getByPlaceholderText(/What was wrong/) as HTMLInputElement;
    const emoji = EMOJI.repeat(1500);

    await user.click(field);
    await user.paste(emoji);

    // Kept whole: 1500 code points is within the server's bound.
    expect([...field.value].length).toBe(1500);
    expect(field.value).toBe(emoji);
  });

  it('never leaves half a character when it does clamp', async () => {
    const user = userEvent.setup();
    mount(target());
    await user.click(screen.getByRole('button', { name: /Not useful/ }));
    const field = screen.getByPlaceholderText(/What was wrong/) as HTMLInputElement;

    await user.click(field);
    await user.paste(EMOJI.repeat(MAX_FEEDBACK_COMMENT_LEN + 100));

    expect([...field.value].length).toBe(MAX_FEEDBACK_COMMENT_LEN);
    // Cut on a character boundary: the value is exactly whole emoji, so no
    // surrogate pair was split and no half character was left behind.
    expect(field.value).toBe(EMOJI.repeat(MAX_FEEDBACK_COMMENT_LEN));
  });
});
