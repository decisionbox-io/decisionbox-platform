'use client';

/**
 * Why a save is unavailable, and — when the reason is on the other tab —
 * which tab and the way across.
 *
 * The reported bug was a dead Save button beside *"Pick a default model — it
 * is what every layer without its own uses."*, on a tab with no model on it:
 * a message naming neither the tab nor the reason. Most of that is fixed by
 * the default pair now living beside its connection, so the message is about
 * a field in front of the user. What is genuinely elsewhere says so here.
 */

import { Alert, Button, Stack, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { LLMConfigTab } from './useLLMConfig';

const TAB_LABEL: Record<LLMConfigTab, string> = {
  providers: 'LLM Providers',
  models: 'Per-layer models',
};

export interface LLMSaveBlockedAlertProps {
  message: string;
  /** The tab the message is about, when it is known. */
  owner: LLMConfigTab | null;
  /** The tab this alert is being rendered on. */
  current: LLMConfigTab;
  /** Switches to `owner`. Omitted where there is nowhere to go. */
  onGo?: (tab: LLMConfigTab) => void;
}

export function LLMSaveBlockedAlert({
  message, owner, current, onGo,
}: LLMSaveBlockedAlertProps) {
  const elsewhere = owner !== null && owner !== current;
  return (
    <Alert color="yellow" icon={<IconAlertCircle size={16} />} mt="sm">
      <Stack gap="xs" align="flex-start">
        <Text size="sm">
          {message}
          {elsewhere && <> This is on the <b>{TAB_LABEL[owner]}</b> tab.</>}
        </Text>
        {elsewhere && onGo && (
          <Button size="xs" variant="light" onClick={() => onGo(owner)}>
            Go to {TAB_LABEL[owner]}
          </Button>
        )}
      </Stack>
    </Alert>
  );
}

export default LLMSaveBlockedAlert;
