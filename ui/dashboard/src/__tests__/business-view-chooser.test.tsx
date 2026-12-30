/**
 * @jest-environment jsdom
 */

/**
 * Being asked which view is yours (#519).
 *
 * The business view existed and nobody was told: the only way to find it was
 * to open the user menu and notice a line. So the dashboard asks once, and
 * the two things that make "once" true are tested here —
 *
 *   every way out of the dialog ANSWERS (Escape and the backdrop included),
 *     because a dialog that can be dismissed without answering is one that
 *     comes back tomorrow;
 *   the answer "the full dashboard" is a VALUE in the cookie, not an absent
 *     cookie, which is the only thing separating "chose this" from "never
 *     asked".
 */

import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ViewChooser from '@/components/business/ViewChooser';
import {
  BUSINESS_MODE,
  FULL_MODE,
  VIEW_MODE_COOKIE,
  hasChosenViewMode,
  readViewMode,
} from '@/lib/business/view-mode';

let params: Record<string, string> = {};
const answered = jest.fn();
jest.mock('next/navigation', () => ({
  useParams: () => params,
}));

const PROJECT = '6a8f4e5c3ac07d0f268a2bc1';

/**
 * jsdom will not submit a form, so this stands in for `requestSubmit` — and
 * fires the submit event, so the component's own handler runs and what is
 * recorded is what would really have been sent.
 */
function watchSubmits(): string[][] {
  const seen: string[][] = [];
  HTMLFormElement.prototype.requestSubmit = function requestSubmit(this: HTMLFormElement) {
    this.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    seen.push(
      Array.from(this.querySelectorAll('input')).map((input) => `${input.name}=${input.value}`),
    );
  };
  return seen;
}

/** What the "stay here" answer actually posted. */
function posted(): Record<string, string> {
  const call = (global.fetch as jest.Mock).mock.calls[0];
  const body = call[1].body as FormData;
  return Object.fromEntries(Array.from(body.entries()).map(([k, v]) => [k, String(v)]));
}

/** The frame the dialog moves focus on. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

beforeEach(() => {
  params = {};
  answered.mockReset();
  global.fetch = jest.fn().mockResolvedValue({ type: 'opaqueredirect', ok: false }) as unknown as typeof fetch;
  window.history.replaceState({}, '', '/projects/x/insights?severity=high');
});

describe('the dialog that asks', () => {
  it('offers both views, and says what each one is for', () => {
    render(<ViewChooser onAnswered={answered} />);
    const business = screen.getByTestId('view-chooser-business');
    const full = screen.getByTestId('view-chooser-full');
    expect(business).toHaveTextContent('Business view');
    expect(business).toHaveTextContent('Read-only');
    expect(full).toHaveTextContent('Full dashboard');
    // Can's words: the full view is the technical one.
    expect(full).toHaveTextContent('technical');
    // And that this is not a decision to agonise over.
    expect(screen.getByTestId('view-chooser')).toHaveTextContent('change this at any time');
  });

  it('posts each answer to the switch endpoint the user menu uses', () => {
    render(<ViewChooser onAnswered={answered} />);
    const business = screen.getByTestId('view-chooser-business').closest('form')!;
    expect(business).toHaveAttribute('action', '/view-mode');
    expect(business.querySelector('input[name="mode"]')).toHaveValue(BUSINESS_MODE);
    expect(business.querySelector('input[name="to"]')).toHaveValue('/b');

    const full = screen.getByTestId('view-chooser-full').closest('form')!;
    expect(full).toHaveAttribute('action', '/view-mode');
    expect(full.querySelector('input[name="mode"]')).toHaveValue(FULL_MODE);
  });

  it('carries the project being read into the business view', () => {
    // Otherwise the business view opens on whatever was last active, which
    // for a first-time reader is nothing at all.
    params = { id: PROJECT };
    render(<ViewChooser onAnswered={answered} />);
    const business = screen.getByTestId('view-chooser-business').closest('form')!;
    expect(business.querySelector('input[name="project"]')).toHaveValue(PROJECT);
  });

  it('does not carry a route segment that is not a project id', () => {
    params = { id: 'new' };
    render(<ViewChooser onAnswered={answered} />);
    const business = screen.getByTestId('view-chooser-business').closest('form')!;
    expect(business.querySelector('input[name="project"]')).toBeNull();
  });

  it('records "stay here" WITHOUT reloading the page', async () => {
    // The 303 would come back to the same address and mount the page again
    // — on the search screen, a second embedding and a second history entry
    // for a question nobody asked twice.
    render(<ViewChooser onAnswered={answered} />);
    await userEvent.click(screen.getByTestId('view-chooser-full'));
    expect(global.fetch).toHaveBeenCalledWith(
      // The form's own action, resolved — one endpoint, not a second path
      // this component invented.
      expect.stringContaining('/view-mode'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(posted()).toEqual({ mode: FULL_MODE, to: '/projects/x/insights?severity=high' });
    expect(answered).toHaveBeenCalled();
  });

  it('falls back to the plain form POST when that request fails', async () => {
    // Which is also what happens with no JavaScript at all: it is a real
    // form, with a real action.
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    const submitted: string[] = [];
    HTMLFormElement.prototype.submit = function submit(this: HTMLFormElement) {
      submitted.push(String((this.elements.namedItem('mode') as HTMLInputElement).value));
    };
    render(<ViewChooser onAnswered={answered} />);
    await userEvent.click(screen.getByTestId('view-chooser-full'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(submitted).toEqual([FULL_MODE]);
    expect(answered).not.toHaveBeenCalled();
  });

  it('answers "stay here" on Escape, with the page they were on', async () => {
    const seen = watchSubmits();
    render(<ViewChooser onAnswered={answered} />);
    // After focus has moved in, which is where a reader's Escape comes from.
    await nextFrame();
    await userEvent.keyboard('{Escape}');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(`mode=${FULL_MODE}`);
    // The address, query and all — filled in at submit, because this
    // component renders on the server too.
    expect(seen[0]).toContain('to=/projects/x/insights?severity=high');
  });

  it('answers the same way when the backdrop is clicked', async () => {
    const seen = watchSubmits();
    render(<ViewChooser onAnswered={answered} />);
    await userEvent.click(screen.getByTestId('view-chooser-backdrop'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(`mode=${FULL_MODE}`);
  });

  it('does not answer when the click was inside it', async () => {
    const seen = watchSubmits();
    render(<ViewChooser onAnswered={answered} />);
    await userEvent.click(screen.getByText('How would you like to use DecisionBox?'));
    expect(seen).toHaveLength(0);
  });

  it('takes the keyboard with it', async () => {
    render(<ViewChooser onAnswered={answered} />);
    // Focus goes in on the frame after mount — `focus()` on something not
    // yet displayed is a no-op that fails silently.
    await nextFrame();
    expect(screen.getByTestId('view-chooser')).toContainElement(
      document.activeElement as HTMLElement,
    );
  });
});

describe('what the cookie remembers', () => {
  const jar = (value?: string) => ({
    get: (name: string) =>
      value !== undefined && name === VIEW_MODE_COOKIE ? { value } : undefined,
  });

  it('knows an unanswered reader from one who chose the dashboard', () => {
    expect(hasChosenViewMode(jar())).toBe(false);
    expect(hasChosenViewMode(jar(''))).toBe(false);
    expect(hasChosenViewMode(jar(FULL_MODE))).toBe(true);
    expect(hasChosenViewMode(jar(BUSINESS_MODE))).toBe(true);
  });

  it('treats a value from a future build as unanswered', () => {
    // And as the full dashboard meanwhile, which is what every deployment
    // that has never heard of the business view does.
    expect(hasChosenViewMode(jar('compact'))).toBe(false);
    expect(readViewMode(jar('compact'))).toBe('full');
  });

  it('reads the recorded "full" exactly as it reads no cookie at all', () => {
    expect(readViewMode(jar(FULL_MODE))).toBe('full');
    expect(readViewMode(jar())).toBe('full');
  });
});
