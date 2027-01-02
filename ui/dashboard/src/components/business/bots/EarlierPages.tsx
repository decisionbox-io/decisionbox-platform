'use client';

// A bot's conversation before its current page, read-only. A long
// conversation is stored as pages; the current one is the live chat, and
// this shows the ones before it on request, oldest first.

import { useEffect, useState } from 'react';
import Markdown from '@/components/common/Markdown';
import { api, type AskSession } from '@/lib/api';
import { botNoteLabel } from '@/components/business/chat/BusinessChat';

export function EarlierPages({ projectId, pages }: { projectId: string; pages: string[] }) {
  const [loaded, setLoaded] = useState<AskSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const out: AskSession[] = [];
        for (const id of pages) out.push(await api.getAskSession(projectId, id));
        if (!cancelled) setLoaded(out);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, pages]);

  if (error) return <div role="alert" style={{ fontSize: 13, color: 'var(--dbx-critical)' }}>{error}</div>;
  if (!loaded) return <div style={{ fontSize: 13, color: 'var(--dbx-text-tertiary)' }}>Loading earlier messages…</div>;
  return (
    <div data-testid="b-bot-earlier" style={{ display: 'flex', flexDirection: 'column', gap: 14, opacity: 0.92 }}>
      {loaded.flatMap((page) =>
        (page.messages ?? []).map((m, i) => (
          <div key={`${page.id}:${i}`} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {m.origin === 'bot_note' || m.origin === 'alert' ? (
              <div style={{ fontSize: 12.5, color: 'var(--dbx-text-tertiary)' }}>{botNoteLabel(m.question)}</div>
            ) : (
              <>
                {m.reply_to && (
                  <div style={{ alignSelf: 'flex-end', fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>Replying to: {m.reply_to.title}</div>
                )}
                <div style={{ alignSelf: 'flex-end', maxWidth: 560, padding: '8px 12px', borderRadius: 14, background: 'var(--dbx-accent-soft)', fontSize: 14, whiteSpace: 'pre-wrap' }}>
                  {m.origin === 'schedule' ? `Scheduled: ${m.question}` : m.question}
                </div>
              </>
            )}
            <Markdown className="dbx-b-embed">{m.answer}</Markdown>
          </div>
        )),
      )}
    </div>
  );
}

export default EarlierPages;
