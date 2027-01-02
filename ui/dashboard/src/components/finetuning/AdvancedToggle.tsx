'use client';

import { ReactNode, useState } from 'react';
import { Button, Collapse, Stack } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

// AdvancedToggle is the disclosure widget used on every wizard step
// to hide the power-user knobs by default. The plan's UX principle is
// "next, next, next, launch for novices; everything-exposed for power
// users" — this component is how each step honours that principle.
export function AdvancedToggle({
  label = 'Advanced',
  defaultOpen = false,
  children,
  testId,
}: {
  label?: string;
  defaultOpen?: boolean;
  children: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Stack gap="xs">
      <Button
        variant="subtle"
        size="xs"
        leftSection={open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        onClick={() => setOpen(!open)}
        style={{ alignSelf: 'flex-start' }}
        data-testid={testId ?? 'advanced-toggle'}
      >
        {label}
      </Button>
      <Collapse in={open}>
        {children}
      </Collapse>
    </Stack>
  );
}
