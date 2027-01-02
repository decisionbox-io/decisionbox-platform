/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { WizardStepper } from '@/components/finetuning/WizardStepper';

function mount(active: number) {
  return render(
    <MantineProvider>
      <WizardStepper active={active} />
    </MantineProvider>,
  );
}

describe('WizardStepper', () => {
  it('renders all four step labels', () => {
    mount(0);
    expect(screen.getByText('Scope')).toBeInTheDocument();
    expect(screen.getByText('Signals')).toBeInTheDocument();
    expect(screen.getByText('Provider')).toBeInTheDocument();
    expect(screen.getByText('Review')).toBeInTheDocument();
  });

  it('marks the active step with data-active=true', () => {
    mount(2);
    expect(screen.getByTestId('step-provider')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('step-scope')).toHaveAttribute('data-active', 'false');
  });

  it('shows a checkmark on completed steps', () => {
    mount(3);
    // 0..2 are done, 3 is active
    expect(screen.getByTestId('step-scope').textContent).toBe('✓');
    expect(screen.getByTestId('step-signals').textContent).toBe('✓');
    expect(screen.getByTestId('step-provider').textContent).toBe('✓');
    expect(screen.getByTestId('step-review').textContent).toBe('4');
  });
});
