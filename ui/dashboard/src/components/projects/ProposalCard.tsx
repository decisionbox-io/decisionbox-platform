'use client';

import { useState } from 'react';
import { Alert, Badge, Button, Card, Group, Stack, Text } from '@mantine/core';
import { IconCheck, IconAlertCircle, IconX, IconRobot } from '@tabler/icons-react';
import { Proposal, askApi } from '@/lib/ask-api';
import AnalysisAreaProposalBody from '@/components/projects/AnalysisAreaProposalBody';

export interface ProposalCardProps {
  projectId: string;
  proposal: Proposal;
  // canActOn gates the Apply / Discard buttons. Set this from the
  // caller's permission for the proposal's type (lib/proposal-permissions).
  // Others see the card body for transparency but can't commit the change.
  canActOn: boolean;
  // onResolved is invoked with the updated proposal after a successful
  // Apply or Discard so the parent can swap the card body for a
  // success / discarded state.
  onResolved?: (updated: Proposal) => void;
}

// ProposalCard renders one pending proposal under an assistant
// message. Apply / Discard hit the corresponding endpoints and call
// back into the parent with the updated row.
export default function ProposalCard({ projectId, proposal, canActOn, onResolved }: ProposalCardProps) {
  const [busy, setBusy] = useState<'apply' | 'reject' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resolved, setResolved] = useState<Proposal | null>(null);

  const current = resolved ?? proposal;

  const apply = async () => {
    setBusy('apply');
    setError(null);
    try {
      const updated = await askApi.applyProposal(projectId, proposal.id);
      setResolved(updated);
      onResolved?.(updated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const reject = async () => {
    setBusy('reject');
    setError(null);
    try {
      const updated = await askApi.rejectProposal(projectId, proposal.id);
      setResolved(updated);
      onResolved?.(updated);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const statusColor = current.status === 'applied' ? 'green'
    : current.status === 'rejected' ? 'gray' : 'blue';

  return (
    <Card withBorder padding="md" radius="md" data-testid="proposal-card">
      <Stack gap="xs">
        <Group gap="xs" justify="space-between" wrap="nowrap">
          <Group gap="xs">
            <IconRobot size={16} stroke={1.5} />
            <Text size="sm" fw={600}>{titleFor(current)}</Text>
          </Group>
          <Badge color={statusColor} variant="light">{current.status}</Badge>
        </Group>
        {current.title && (
          <Text size="sm">{current.title}</Text>
        )}
        {current.description && (
          <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
            {current.description}
          </Text>
        )}
        {bodyFor(current)}
        {error && (
          <Alert color="red" icon={<IconAlertCircle />} variant="light">
            {error}
          </Alert>
        )}
        {current.status === 'pending' && canActOn && (
          <Group gap="xs" justify="flex-end">
            <Button
              size="xs"
              variant="default"
              leftSection={<IconX size={14} />}
              onClick={reject}
              loading={busy === 'reject'}
              disabled={busy !== null}
              data-testid="proposal-discard-button"
            >
              Discard
            </Button>
            <Button
              size="xs"
              leftSection={<IconCheck size={14} />}
              onClick={apply}
              loading={busy === 'apply'}
              disabled={busy !== null}
              data-testid="proposal-apply-button"
            >
              Apply
            </Button>
          </Group>
        )}
        {current.status === 'pending' && !canActOn && (
          <Text size="xs" c="dimmed">
            Members and admins can apply this proposal.
          </Text>
        )}
        {current.status === 'applied' && (
          <Text size="xs" c="green">
            {appliedHintFor(current)}
          </Text>
        )}
        {current.status === 'rejected' && (
          <Text size="xs" c="dimmed">Discarded.</Text>
        )}
      </Stack>
    </Card>
  );
}

// bodyFor renders the type-specific detail under the title and description.
//
// The card stays generic: a type with nothing extra to show renders nothing
// here, which is every type that existed before the analysis-area ones — their
// whole change fits in the title and description.
function bodyFor(p: Proposal): React.ReactNode {
  switch (p.type) {
    case 'analysis_area':
    case 'analysis_area_edit':
      return <AnalysisAreaProposalBody proposal={p} />;
    default:
      return null;
  }
}

function titleFor(p: Proposal): string {
  switch (p.type) {
    case 'note': return 'Suggested note';
    case 'discovery_scope': return 'Suggested discovery scope';
    case 'analysis_area': return 'New analysis area';
    case 'analysis_area_edit': return 'Analysis area change';
    default: return `Suggested ${p.type}`;
  }
}

function appliedHintFor(p: Proposal): string {
  switch (p.type) {
    case 'note': return 'Applied — see Knowledge Sources for the new note.';
    case 'discovery_scope': return 'Applied — see Discovery Scope for the updated table list.';
    case 'analysis_area': return 'Applied — the area is in the Playbook and the next discovery run will execute it.';
    case 'analysis_area_edit': return 'Applied — the Playbook now has the rewritten area.';
    default: return `Applied — see settings for the new ${p.type}.`;
  }
}
