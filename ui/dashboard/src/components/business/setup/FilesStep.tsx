'use client';

// Add files (Can, 25 Dec 2026). A dashed area to drop the files on, the
// files as plain rows, and Next. Next hands the files to the same reader the
// full view's upload panel uses; once they are being read, the workspace
// takes over and the reader moves on to "DecisionBox is learning your work".

import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { FileButton } from '@mantine/core';
import { IconFileSpreadsheet, IconFileText, IconUpload, IconX } from '@tabler/icons-react';
import { BackLink, PageHeader, InlineError, LoadingBlocks } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { projectSetupApi, type ProjectSetup } from '@/lib/business/project-setup-api';
import { ingestionApi, type IngestionSession, type SessionFile } from '@/lib/ingestion-api';

/** The session has its files and is reading them, or is done. */
export function filesSubmitted(session: IngestionSession | null): boolean {
  return Boolean(session && session.state && session.state !== 'uploading' && session.state !== 'failed');
}

const DATA_TYPES = ['csv', 'xlsx', 'xlsm', 'xls'];
const ACCEPT = '.xlsx,.xlsm,.xls,.csv,.pdf,.docx,.pptx,.md,.txt';

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function FilesStep({ projectId, onStarted }: { projectId: string; onStarted: (s: ProjectSetup) => void }) {
  const [session, setSession] = useState<IngestionSession | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(false);
  const resetRef = useRef<() => void>(null);

  // Each change answers with the whole session, so they go one at a time:
  // a slower answer can never land last with an older list.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const serialize = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(fn, fn);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  // Once the files are being read, the setup carries on behind the scenes.
  const apply = useCallback(
    (s: IngestionSession | null) => {
      setSession(s);
      if (asked.current || !filesSubmitted(s)) return;
      asked.current = true;
      projectSetupApi.start(projectId).then(onStarted, (e: Error) => {
        asked.current = false;
        setStarting(false);
        setError(e.message);
      });
    },
    [projectId, onStarted],
  );

  useEffect(() => {
    let live = true;
    ingestionApi.get(projectId).then(
      (s) => live && apply(s),
      (e: Error) => live && setError(e.message),
    ).finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [projectId, apply]);

  const add = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const f of files) apply(await serialize(() => ingestionApi.uploadFile(projectId, f)));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setUploading(false);
      resetRef.current?.();
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      apply(await serialize(() => ingestionApi.removeFile(projectId, id)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const next = async () => {
    setStarting(true);
    setError(null);
    // The files are already being read: only the hand-over is asked again.
    if (filesSubmitted(session)) {
      apply(session);
      return;
    }
    try {
      apply(await serialize(() => ingestionApi.run(projectId, { rebuild: false })));
    } catch (e) {
      setStarting(false);
      setError((e as Error).message);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void add(Array.from(e.dataTransfer.files));
  };

  const files = session?.files ?? [];
  const hasData = files.some((f) => DATA_TYPES.includes(f.type) && f.status !== 'failed');
  const failed = session?.state === 'failed' ? session.error : null;

  return (
    <div data-testid="b-setup-files-step" className="dbx-b-setupnarrow">
      <div className="dbx-b-setupback">
        <BackLink href={businessRoutes.newProject} testId="b-setup-back">Back</BackLink>
      </div>
      <PageHeader title="Add your files" description="Start with the Excel or CSV files you use most often." />
      {!loaded ? (
        <LoadingBlocks rows={1} height={200} />
      ) : (
        <div className="dbx-b-panel" style={{ padding: 24 }}>
          <FileButton onChange={add} multiple accept={ACCEPT} resetRef={resetRef}>
            {(props) => (
              <div
                {...props}
                role="button"
                tabIndex={0}
                className="dbx-b-drop"
                data-dragging={dragging ? 'true' : undefined}
                data-compact={files.length > 0 ? 'true' : undefined}
                data-testid="b-setup-drop"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    props.onClick();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={onDrop}
              >
                {files.length === 0 && <IconUpload size={32} aria-hidden />}
                <span className="dbx-b-drop-title">
                  {uploading ? 'Uploading…' : dragging ? 'Drop to add files' : files.length ? 'Drop more files here' : 'Drop your files here'}
                </span>
                {!uploading && !dragging && (
                  <span className="dbx-b-drop-note">
                    or <span className="dbx-b-drop-link">browse files</span>
                  </span>
                )}
                {files.length === 0 && (
                  <span className="dbx-b-drop-formats">Excel and CSV for your data · PDF, Word, PowerPoint or text for context</span>
                )}
              </div>
            )}
          </FileButton>

          {files.length > 0 && (
            <ul className="dbx-b-filelist" data-testid="b-setup-files">
              {files.map((f) => (
                <FileRow key={f.id} file={f} onRemove={starting ? undefined : () => void remove(f.id)} />
              ))}
            </ul>
          )}

          {(error || failed) && (
            <div style={{ marginTop: 16 }}>
              <InlineError message={(error || failed) as string} testId="b-setup-files-error" />
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginTop: 20 }}>
            <span className="dbx-b-connectnote" style={{ margin: 0 }}>Your files are never used to train models or systems for other customers.</span>
            <button
              type="button"
              className="dbx-b-btn dbx-b-btn-primary"
              data-testid="b-setup-files-next"
              disabled={!hasData || uploading || starting}
              style={{ minWidth: 120 }}
              onClick={() => void next()}
            >
              {starting ? 'Starting…' : 'Next'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function FileRow({ file, onRemove }: { file: SessionFile; onRemove?: () => void }) {
  const data = DATA_TYPES.includes(file.type);
  const Icon = data ? IconFileSpreadsheet : IconFileText;
  const notes = file.status === 'failed' && file.error ? [file.error] : file.notes ?? [];
  return (
    <li className="dbx-b-filerow" data-testid="b-setup-file" data-failed={file.status === 'failed' ? 'true' : undefined}>
      <span className="dbx-b-fileicon" aria-hidden>
        <Icon size={20} />
      </span>
      <span className="dbx-b-filetext">
        <span className="dbx-b-filename">{file.name}</span>
        <span className="dbx-b-filemeta">
          {size(file.size_bytes)}
          {data ? '' : ' · read for context'}
        </span>
        {notes.map((n) => (
          <span key={n} className="dbx-b-filenote">
            {n}
          </span>
        ))}
      </span>
      {onRemove && (
        <button type="button" className="dbx-b-iconbtn" aria-label={`Remove ${file.name}`} title="Remove" onClick={onRemove}>
          <IconX size={16} />
        </button>
      )}
    </li>
  );
}
