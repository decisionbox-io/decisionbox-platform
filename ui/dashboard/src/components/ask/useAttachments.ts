'use client';

// useAttachments holds one conversation's attached files for a composer:
// whether this person may attach here, the files the conversation has, the
// ones on their way up, and what went wrong. Shared by the Ask page's panel
// and the business view's chat, so the two cannot disagree about the rules.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  askAttachmentsApi,
  checkBeforeUpload,
  isSent,
  type AskAttachment,
  type AttachmentsConfig,
} from '@/lib/ask-attachments-api';

export interface PendingUpload {
  key: string;
  name: string;
}

export interface UseAttachments {
  /** Attachments can be used here: the deployment runs them and the role allows it. */
  available: boolean;
  config: AttachmentsConfig | null;
  /** Every file of the conversation. */
  files: AskAttachment[];
  /** The files waiting in the composer for the next question. */
  unsent: AskAttachment[];
  /** The files sent with question `index`. */
  sentWith: (index: number) => AskAttachment[];
  /** The next question, at `index`, takes the waiting files with it. */
  markSent: (index: number) => void;
  pending: PendingUpload[];
  error: string | null;
  clearError: () => void;
  /** Attach files, one after another. Starts a conversation if there is none. */
  add: (files: File[]) => Promise<void>;
  remove: (file: AskAttachment) => Promise<void>;
}

export function useAttachments({
  projectId,
  sessionId,
  enabled = true,
  revision = 0,
  onSessionStarted,
}: {
  projectId: string;
  sessionId: string | null;
  /** The caller's own reasons to switch attachments off (a playbook surface). */
  enabled?: boolean;
  /**
   * Changes when the conversation does (its message count): the list is read
   * again, so which question each file went with comes from the server.
   */
  revision?: number;
  /** An upload started a conversation: the caller adopts it. */
  onSessionStarted: (sessionId: string) => void;
}): UseAttachments {
  const [config, setConfig] = useState<AttachmentsConfig | null>(null);
  const [files, setFiles] = useState<AskAttachment[]>([]);
  const [pending, setPending] = useState<PendingUpload[]>([]);
  const [error, setError] = useState<string | null>(null);
  // The conversation an upload in progress belongs to. A ref, because the
  // first upload of a new conversation learns its id mid-way through a batch.
  const sessionRef = useRef<string | null>(sessionId);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    askAttachmentsApi.config(projectId)
      .then((c) => { if (live) setConfig(c); })
      .catch(() => { if (live) setConfig(null); });
    return () => { live = false; };
  }, [projectId, enabled]);

  useEffect(() => {
    sessionRef.current = sessionId;
    setError(null);
    if (!sessionId || !enabled || !config?.enabled) {
      // Kept as it is when already empty: a state change here re-renders
      // the conversation mid-way through restoring a turn.
      setFiles((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let live = true;
    askAttachmentsApi.list(projectId, sessionId)
      // Merged rather than replaced: an upload that finished while the list
      // was on its way must not disappear from the chips.
      .then((list) => {
        if (!live) return;
        // A question this screen just sent may reach the server's list
        // before the server has recorded it: the file keeps the question
        // it was sent with here rather than jumping back to the composer.
        setFiles((prev) => {
          const sentHere = new Map(prev.filter(isSent).map((p) => [p.id, p.message]));
          const merged = list.map((l) => (!isSent(l) && sentHere.has(l.id) ? { ...l, message: sentHere.get(l.id) } : l));
          return [...merged, ...prev.filter((p) => p.session_id === sessionId && !list.some((l) => l.id === p.id))];
        });
      })
      .catch(() => { if (live) setFiles([]); });
    return () => { live = false; };
  }, [projectId, sessionId, enabled, config?.enabled, revision]);

  // Uploads run one after another, across calls too: a second file dropped
  // on a new chat before the first has come back would otherwise start a
  // second conversation.
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  // The files as the next upload should count them for the limits.
  const filesRef = useRef<AskAttachment[]>(files);
  filesRef.current = files;

  const upload = useCallback(async (incoming: File[]) => {
    if (!config?.enabled || incoming.length === 0) return;
    // The conversation this batch belongs to. If the reader moves to another
    // one meanwhile, the rest of the batch is dropped rather than attached
    // to whatever is on screen.
    let batchSession = sessionRef.current;
    let current = filesRef.current;
    for (const file of incoming) {
      if (sessionRef.current !== batchSession) return;
      const problem = checkBeforeUpload(file, config, current);
      if (problem) {
        setError(problem);
        continue;
      }
      const key = `${file.name}-${file.size}-${Date.now()}-${Math.random()}`;
      setPending((p) => [...p, { key, name: file.name }]);
      try {
        const res = await askAttachmentsApi.upload(projectId, batchSession, file);
        if (!batchSession) {
          if (sessionRef.current !== null) return; // moved on while the first upload ran
          batchSession = res.session_id;
          sessionRef.current = res.session_id;
          onSessionStarted(res.session_id);
        }
        if (sessionRef.current !== batchSession) return;
        current = [...current, res.attachment];
        setFiles((f) => [...f.filter((x) => x.id !== res.attachment.id), res.attachment]);
      } catch (err) {
        if (sessionRef.current === batchSession) setError((err as Error).message);
      } finally {
        setPending((p) => p.filter((x) => x.key !== key));
      }
    }
  }, [config, projectId, onSessionStarted]);

  const add = useCallback((incoming: File[]) => {
    setError(null);
    const next = queueRef.current.then(() => upload(incoming));
    queueRef.current = next.catch(() => {});
    return next;
  }, [upload]);

  const remove = useCallback(async (file: AskAttachment) => {
    const sid = sessionRef.current;
    if (!sid) return;
    setError(null);
    try {
      await askAttachmentsApi.remove(projectId, sid, file.id);
      setFiles((f) => f.filter((x) => x.id !== file.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [projectId]);

  const markSent = useCallback((index: number) => {
    setFiles((prev) => (prev.some((f) => !isSent(f))
      ? prev.map((f) => (isSent(f) ? f : { ...f, message: index }))
      : prev));
  }, []);

  return {
    available: enabled && !!config?.enabled,
    config,
    files,
    unsent: files.filter((f) => !isSent(f)),
    sentWith: (index: number) => files.filter((f) => f.message === index),
    markSent,
    pending,
    error,
    clearError: () => setError(null),
    add,
    remove,
  };
}

// filesOf turns a drop or a file input into a list.
export function filesOf(list: FileList | null | undefined): File[] {
  return list ? Array.from(list) : [];
}
