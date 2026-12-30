'use client';

import { Group, Text } from '@mantine/core';

// WizardStepper renders the inline step indicator at the top of the
// wizard. The plan's UX is 3 configuration steps + a Review/Launch
// screen — the indicator labels the 4 visible positions so the user
// always knows where they are.
const STEPS = [
  { key: 'scope', label: 'Scope' },
  { key: 'signals', label: 'Signals' },
  { key: 'provider', label: 'Provider' },
  { key: 'review', label: 'Review' },
];

export function WizardStepper({ active }: { active: number }) {
  return (
    <Group justify="center" gap="lg" data-testid="wizard-stepper">
      {STEPS.map((s, i) => {
        const isActive = i === active;
        const isDone = i < active;
        return (
          <Group key={s.key} gap={6} align="center">
            <div
              data-testid={`step-${s.key}`}
              data-active={isActive}
              style={{
                width: 24,
                height: 24,
                borderRadius: '50%',
                background: isActive
                  ? 'var(--mantine-color-blue-6, #1971c2)'
                  : isDone
                    ? 'var(--mantine-color-green-6, #2f9e44)'
                    : 'var(--mantine-color-gray-3, #dee2e6)',
                color: '#fff',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {isDone ? '✓' : i + 1}
            </div>
            <Text size="sm" fw={isActive ? 600 : 400} c={isActive ? undefined : 'dimmed'}>
              {s.label}
            </Text>
          </Group>
        );
      })}
    </Group>
  );
}
