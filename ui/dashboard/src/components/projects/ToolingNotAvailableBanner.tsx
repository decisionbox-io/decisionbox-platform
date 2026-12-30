'use client';

import { Alert, Button } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import Link from 'next/link';

export interface ToolingNotAvailableBannerProps {
  projectId: string;
  provider: string;
  // message is the API's 409 body message (from
  // AskToolingNotAvailableError). When set we render it verbatim so
  // operators see the exact server-side reason; when empty we fall
  // back to a static dashboard-side phrasing for the same condition.
  message?: string;
}

// ToolingNotAvailableBanner renders the blocking notice on the Ask
// page when the project's LLM provider does not support tool use.
// Renders the API's documented 409 message when one is provided
// (so operator-facing text stays in sync with the server) and falls
// back to a dashboard-side phrasing otherwise. Links to the project's
// provider settings so the operator can switch.
export default function ToolingNotAvailableBanner({
  projectId,
  provider,
  message,
}: ToolingNotAvailableBannerProps) {
  return (
    <Alert
      color="yellow"
      icon={<IconAlertCircle />}
      title="Ask requires a tool-using LLM provider"
      data-testid="tooling-not-available-banner"
    >
      <p>
        {message
          ? message
          : `Tooling is not available in the LLM you chose${provider ? ` (${provider})` : ''}. Switch to Claude, OpenAI, or Bedrock to use Ask.`}
      </p>
      <Button
        component={Link}
        href={`/projects/${projectId}/settings`}
        variant="default"
        size="xs"
        mt="sm"
      >
        Open provider settings
      </Button>
    </Alert>
  );
}
