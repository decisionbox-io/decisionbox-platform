'use client';

// Ask: this reader's conversations about the project (#519).
//
// The list is its own screen and one conversation is its own URL
// (`/b/threads/{id}`), as on the phone — the sidebar's recent conversations
// need somewhere to lead. A conversation renders the enterprise Ask panel
// itself: Markdown answers, collapsible sources, tool-activity replay, charts
// and generated documents, with resume-across-reload. One implementation, not
// a second chat.

import Link from 'next/link';
import { IconPlus } from '@tabler/icons-react';
import { THREAD_LIMIT, useBusiness } from '@/components/business/BusinessProvider';
import ThreadRows from '@/components/business/ThreadRows';
import {
  ContentWidth,
  EmptyState,
  InlineError,
  LoadingBlocks,
  NoProjectSelected,
  ScreenHero,
  Panel,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { count } from '@/lib/business/format';

export default function BusinessThreadsPage() {
  const { projectId, threads, threadsError, reloadThreads } = useBusiness();

  if (!projectId) {
    return (
      <NoProjectSelected>
        Pick a project from the sidebar and your conversations about it appear here.
      </NoProjectSelected>
    );
  }

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-testid="b-threads">
        <ScreenHero
          title="Conversations"
          below={
            <Link href={businessRoutes.newThreadFresh()} data-testid="b-threads-new" className="dbx-b-btn dbx-b-btn-primary"
              style={{ marginTop: 16 }}>
              <IconPlus size={16} />
              New question
            </Link>
          }
        >
          <span data-testid="b-threads-count">
            {threads === null
              ? 'Your conversations'
              : threads.length === 0
                ? 'No conversations yet'
                : threads.length >= THREAD_LIMIT
                  // A full page is a floor, not a total: the server returned as
                  // many as were asked for and there may be older ones. Saying
                  // "30 conversations" to a reader with two hundred is a number
                  // that is simply wrong.
                  ? `The ${count(threads.length)} most recent`
                  : `${count(threads.length)} ${threads.length === 1 ? 'conversation' : 'conversations'}`}
          </span>
          {'. Answers cite the findings they came from.'}
        </ScreenHero>

        {threadsError && <InlineError message={threadsError} onRetry={reloadThreads} testId="b-threads-error" />}

        {threads === null && <LoadingBlocks rows={3} height={62} />}

        {threads !== null && threads.length === 0 && !threadsError && (
          <EmptyState
            title="Nothing asked yet"
            description="Ask a question and it will be waiting here next time."
            testId="b-threads-empty"
          />
        )}

        {threads !== null && threads.length > 0 && (
          <Panel rows testId="b-threads-rows">
            {/* The same rows the chat view shows beside a conversation. */}
            <ThreadRows threads={threads} projectId={projectId} />
          </Panel>
        )}
      </div>
    </ContentWidth>
  );
}
