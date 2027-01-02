/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { StatusBadge } from '@/components/finetuning/StatusBadge';

function mount(status: string) {
  return render(<StatusBadge status={status as never} />);
}

describe('StatusBadge', () => {
  it.each([
    'queued',
    'building',
    'ready',
    'succeeded',
    'failed',
    'cancelled',
  ])('renders status %s as a Pill with the design-token colour mapping', (status) => {
    mount(status);
    const el = screen.getByText(status);
    expect(el).toBeInTheDocument();
    // Sanity: the rendered element carries a background style sourced from
    // a CSS custom property — i.e. it's going through Pill / design tokens
    // and not Mantine's color palette.
    const bg = (el as HTMLElement).style.background;
    expect(bg).toMatch(/var\(--db-/);
  });

  it('falls back to the muted token for unknown status strings', () => {
    mount('frobnicating');
    const el = screen.getByText('frobnicating');
    expect(el).toBeInTheDocument();
    expect((el as HTMLElement).style.background).toBe('var(--db-bg-muted)');
  });
});
