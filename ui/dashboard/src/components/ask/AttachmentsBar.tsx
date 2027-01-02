'use client';

/**
 * File attachments in an Ask composer: the paperclip, the chips of the files
 * this conversation holds, and the drop overlay.
 *
 * Deliberately separate from uploading a knowledge source. An attachment
 * belongs to this one conversation and is read by the model on demand; it is
 * never indexed, and it goes when the conversation is deleted. The wording
 * says so, so nobody uploads here expecting to teach the whole project.
 */

import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ActionIcon, Loader, Tooltip } from '@mantine/core';
import { IconPaperclip, IconPhoto, IconFileText, IconX, IconUpload } from '@tabler/icons-react';
import { attachmentDownloadURL, formatSize, type AskAttachment } from '@/lib/ask-attachments-api';
import { downloadReport } from '@/lib/reports-api';
import { filesOf, type UseAttachments } from '@/components/ask/useAttachments';

/** The paperclip and its hidden file input. */
export function AttachButton({ attachments, disabled }: { attachments: UseAttachments; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  if (!attachments.available || !attachments.config) return null;
  const accept = attachments.config.accept_extensions.join(',');
  return (
    <>
      <Tooltip label="Attach files to this conversation" withArrow>
        <ActionIcon
          size="lg"
          variant="subtle"
          color="gray"
          aria-label="Attach files"
          data-testid="ask-attach-button"
          disabled={disabled}
          onClick={() => input.current?.click()}
          style={{ height: 42, width: 42 }}
        >
          <IconPaperclip size={18} />
        </ActionIcon>
      </Tooltip>
      <input
        ref={input}
        type="file"
        multiple
        accept={accept}
        data-testid="ask-attach-input"
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = filesOf(e.currentTarget.files);
          e.currentTarget.value = '';
          void attachments.add(picked);
        }}
      />
    </>
  );
}

/**
 * The files waiting in the composer for the next question, those uploading,
 * and any error. Once a question is sent its files move into the transcript,
 * onto that question (SentFiles).
 */
export function AttachmentChips({ attachments }: { attachments: UseAttachments }) {
  const { unsent: files, pending, error } = attachments;
  if (!attachments.available || (files.length === 0 && pending.length === 0 && !error)) return null;
  return (
    <div data-testid="ask-attachments" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8 }}>
      {(files.length > 0 || pending.length > 0) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--db-text-tertiary)' }}>Sent with your next question:</span>
          {files.map((f) => (
            <Chip key={f.id} icon={f.image ? <IconPhoto size={13} /> : <IconFileText size={13} />} title={`${f.name} · ${formatSize(f.size)}`}>
              <span data-testid="ask-attachment-chip">{f.name}</span>
              <span style={{ color: 'var(--db-text-tertiary)' }}>{formatSize(f.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                data-testid="ask-attachment-remove"
                onClick={() => void attachments.remove(f)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: 'inherit', display: 'inline-flex' }}
              >
                <IconX size={12} />
              </button>
            </Chip>
          ))}
          {pending.map((p) => (
            <Chip key={p.key} icon={<Loader size={11} />} title={`Uploading ${p.name}`}>
              <span data-testid="ask-attachment-pending">{p.name}</span>
            </Chip>
          ))}
        </div>
      )}
      {error && (
        <div role="alert" data-testid="ask-attachments-error" style={{
          display: 'flex', alignItems: 'center', gap: 8, fontSize: 12,
          color: 'var(--db-red-text, #c0392b)',
        }}>
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" aria-label="Dismiss" onClick={attachments.clearError}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'inherit', padding: 0 }}>×</button>
        </div>
      )}
    </div>
  );
}

/**
 * The files a question was sent with, under it in the transcript — so a
 * conversation reopened later still shows what was asked about. Each one
 * downloads.
 */
export function SentFiles({
  files,
  projectId,
  sessionId,
}: {
  files: AskAttachment[];
  projectId: string;
  sessionId: string | null;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  if (files.length === 0 || !sessionId) return null;
  return (
    <div data-testid="ask-sent-files" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, maxWidth: '75%' }}>
        {files.map((f) => (
          <button
            key={f.id}
            type="button"
            data-testid="ask-sent-file"
            title={`Download ${f.name}`}
            onClick={() => {
              setFailed(null);
              void downloadReport(attachmentDownloadURL(projectId, sessionId, f.id), f.name)
                .catch((err: unknown) => setFailed(err instanceof Error ? err.message : 'It could not be downloaded.'));
            }}
            style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            <Chip icon={f.image ? <IconPhoto size={13} /> : <IconFileText size={13} />} title={`${f.name} · ${formatSize(f.size)}`}>
              <span>{f.name}</span>
              <span style={{ color: 'var(--db-text-tertiary)' }}>{formatSize(f.size)}</span>
            </Chip>
          </button>
        ))}
      </div>
      {failed && <span role="alert" style={{ fontSize: 12, color: 'var(--db-red-text, #c0392b)' }}>{failed}</span>}
    </div>
  );
}

function Chip({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <span title={title} style={{
      display: 'inline-flex', alignItems: 'center', gap: 5, maxWidth: 280,
      fontSize: 12, color: 'var(--db-text-secondary)', background: 'var(--db-bg-muted)',
      border: '1px solid var(--db-border-default)', borderRadius: 6, padding: '3px 8px',
      whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    }}>
      {icon}
      {children}
    </span>
  );
}

/**
 * Drop files anywhere on the conversation. Returns the handlers for the
 * element that receives the drop, and the overlay to render inside it while
 * a file is held over it.
 */
export function useFileDrop(attachments: UseAttachments) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const handlers = attachments.available ? {
    onDragEnter: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setOver(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
    },
    onDragLeave: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    },
    onDrop: (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      void attachments.add(filesOf(e.dataTransfer?.files));
    },
  } : {};
  const overlay = over ? (
    <div data-testid="ask-drop-overlay" style={{
      position: 'absolute', inset: 8, zIndex: 5, pointerEvents: 'none',
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8,
      border: '2px dashed var(--db-blue-text)', borderRadius: 12,
      background: 'color-mix(in srgb, var(--db-bg-page) 88%, transparent)',
      color: 'var(--db-text-secondary)', fontSize: 14,
    }}>
      <IconUpload size={28} />
      Drop files to attach them to this conversation
    </div>
  ) : null;
  return { handlers, overlay };
}

export type { AskAttachment };
