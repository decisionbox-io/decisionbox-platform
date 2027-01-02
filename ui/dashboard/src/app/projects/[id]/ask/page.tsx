// ENTERPRISE OVERLAY of the community Ask page. It keeps the breadcrumb /
// header / full-bleed chrome and renders the shared enterprise <ChatPanel>
// (proposals + data-query + charts) — the exact same component the global chat
// drawer uses, so page and drawer never diverge.
//
// ?surface=playbook&datasource=<id> switches the same screen into the Playbook
// editor: one chat implementation, one chat screen, a different conversation.
// The heading and the breadcrumb change; everything below is the panel's own
// mode.
'use client';

import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import Shell from '@/components/layout/AppShell';
import ChatPanel from '@/components/ask/ChatPanel';
import { api } from '@/lib/api';

export default function AskPage() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const initialQuestion = searchParams.get('q') || '';
  // Anything other than the one known value is the Ask surface. A malformed
  // parameter must not open a different conversation than the user meant.
  const playbook = searchParams.get('surface') === 'playbook';
  const datasourceId = searchParams.get('datasource') || undefined;
  const [project, setProject] = useState<{ name: string } | null>(null);

  useEffect(() => {
    api.getProject(id).then(p => setProject({ name: p.name })).catch(() => {});
  }, [id]);

  const crumbLabel = playbook ? 'Playbook: edit by chat' : 'Assistant';
  const heading = playbook ? 'Edit the Playbook by chat' : 'Ask Your Insights';
  const subtitle = playbook
    ? 'Generate, improve and de-overlap this project\u2019s analysis areas. Every change is a proposal you approve.'
    : 'AI-synthesized answers with conversation context';
  const back = playbook ? { label: 'Playbook', href: `/projects/${id}/prompts` } : null;

  return (
    <Shell fullWidth breadcrumb={project ? [
      { label: project.name, href: `/projects/${id}` },
      ...(back ? [back] : []),
      { label: crumbLabel },
    ] : undefined}>
      <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - var(--db-topbar-height))', margin: '-24px -24px -24px -24px', overflow: 'hidden' }}>
        <div style={{ padding: '24px 24px 0', flexShrink: 0 }}>
          <h1 style={{ fontSize: 22, fontWeight: 600, color: 'var(--db-text-primary)', margin: '0 0 4px' }}>
            {heading}
          </h1>
          <p style={{ fontSize: 13, color: 'var(--db-text-tertiary)', margin: 0 }}>
            {subtitle}
          </p>
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          {/* Keyed by surface. Navigating between Ask and the Playbook editor
              changes only the query string, so React would otherwise keep the
              same panel — and with it the session id and the messages of the
              conversation the user just left, under a heading that now says
              something else. */}
          <ChatPanel
            key={`${id}:${playbook ? 'playbook' : 'ask'}`}
            projectId={id}
            initialQuestion={initialQuestion}
            showHistory
            surface={playbook ? 'playbook' : 'ask'}
            datasourceId={datasourceId}
          />
        </div>
      </div>
    </Shell>
  );
}
