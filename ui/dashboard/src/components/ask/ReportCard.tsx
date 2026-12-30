// ReportCard hands over a document the turn produced, inline with the answer.
// The chat already says where the report went; this is what lets someone take
// it from the conversation itself, without going to the Reports page first.
//
// It WAS a plain link, on the reasoning that the browser would follow the
// server's Content-Disposition and nothing would be held in memory. That is
// true right up until the server refuses: a document that was deleted, or one
// that belongs to whoever made it — which is how `reports.ErrNotFound` reads
// to everybody else — then navigates the reader away from the app to a blank
// page showing `{"error":"report not found"}`. So the request is made here,
// the bytes are saved only if they arrive, and a refusal is said on the card.
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Button } from '@mantine/core';
import {
  IconDownload, IconFileTypePdf, IconFileTypeXls, IconFileTypeDocx, IconFileTypePpt,
} from '@tabler/icons-react';
import {
  FORMAT_LABELS,
  downloadReport,
  reportFilename,
  type ReportArtifact,
  type ReportFormat,
} from '@/lib/reports-api';

const FORMAT_ICONS: Record<ReportFormat, typeof IconFileTypePdf> = {
  pdf: IconFileTypePdf,
  xlsx: IconFileTypeXls,
  docx: IconFileTypeDocx,
  pptx: IconFileTypePpt,
};

export default function ReportCard({
  projectId,
  artifact,
  libraryHref,
}: {
  projectId: string;
  artifact: ReportArtifact;
  // Where "in Reports" leads. Defaults to the full view's library; the
  // business view passes its own, which is read-only (#519).
  libraryHref?: string;
}) {
  const Icon = FORMAT_ICONS[artifact.format] ?? IconFileTypePdf;
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
      border: '1px solid var(--db-border-default)', borderRadius: 'var(--db-radius-lg)',
      background: 'var(--db-bg-muted)', padding: '10px 12px',
    }}>
      <Icon size={28} color="var(--db-text-secondary)" style={{ flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{
          fontSize: 14, fontWeight: 600, color: 'var(--db-text-primary)',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>
          {artifact.title}
        </div>
        <div style={{ fontSize: 12, color: 'var(--db-text-tertiary)' }}>
          {FORMAT_LABELS[artifact.format] ?? artifact.format}
          {' · '}version {artifact.version}
          {' · '}
          <Link href={libraryHref ?? `/projects/${projectId}/reports`} style={{ color: 'var(--db-text-link)', textDecoration: 'none' }}>
            in Reports
          </Link>
        </div>
      </div>
      <Button
        component="a"
        href={artifact.href}
        size="compact-sm"
        variant="light"
        loading={saving}
        leftSection={<IconDownload size={14} />}
        style={{ flexShrink: 0 }}
        data-testid="report-download"
        onClick={(event: React.MouseEvent) => {
          event.preventDefault();
          setFailed(null);
          setSaving(true);
          void downloadReport(
            artifact.href,
            reportFilename(artifact.title, artifact.format, artifact.version),
          )
            .catch((err: unknown) =>
              setFailed(err instanceof Error ? err.message : 'It could not be downloaded.'),
            )
            .finally(() => setSaving(false));
        }}
      >
        Download
      </Button>
      {failed && (
        <p
          data-testid="report-download-error"
          style={{
            flexBasis: '100%',
            margin: 0,
            fontSize: 12.5,
            color: 'var(--db-danger, #B42318)',
          }}
        >
          {failed}
        </p>
      )}
    </div>
  );
}
