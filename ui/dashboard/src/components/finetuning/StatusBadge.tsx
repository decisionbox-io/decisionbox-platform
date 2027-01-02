'use client';

import { Pill } from '@/components/common/UIComponents';
import { DatasetStatus, JobStatus } from '@/lib/finetuning-api';

// StatusBadge wraps the dashboard's shared `Pill` so fine-tuning
// status chips render with the same colour tokens the rest of the
// app uses (severity badges, validation badges, etc.). Each
// status maps to one of the `--db-*` colour pairs defined in
// styles/tokens.css; falls back to neutral muted for any value
// the map doesn't know about so a future status surfaces visibly
// but doesn't crash.
const STATUS_TOKENS: Record<string, { bg: string; color: string }> = {
  queued:     { bg: 'var(--db-bg-muted)',  color: 'var(--db-text-secondary)' },
  building:   { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  uploading:  { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  validating: { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  running:    { bg: 'var(--db-blue-bg)',   color: 'var(--db-blue-text)' },
  ready:      { bg: 'var(--db-green-bg)',  color: 'var(--db-green-text)' },
  succeeded:  { bg: 'var(--db-green-bg)',  color: 'var(--db-green-text)' },
  failed:     { bg: 'var(--db-red-bg)',    color: 'var(--db-red-text)' },
  cancelled:  { bg: 'var(--db-amber-bg)',  color: 'var(--db-amber-text)' },
};

export function StatusBadge({ status }: { status: JobStatus | DatasetStatus | string }) {
  const tokens = STATUS_TOKENS[status] ?? { bg: 'var(--db-bg-muted)', color: 'var(--db-text-secondary)' };
  return <Pill bg={tokens.bg} color={tokens.color}>{status}</Pill>;
}
