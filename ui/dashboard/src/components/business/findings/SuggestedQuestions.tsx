'use client';

// Starter questions about one finding (#519).
//
// Ported from the mobile client's `features/chat/widgets/seed_context_view.dart`
// (`SuggestedQuestions`): picking one opens a chat anchored to this finding
// that asks it straight away. The questions are generated and cached
// server-side; a deployment that cannot produce them answers with none, and
// then this renders nothing at all rather than an empty card.

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { QuestionPills } from '@/components/business/chat/QuestionPills';
import { businessRoutes } from '@/lib/business/routes';
import type { FindingKind } from '@/lib/business/finding';

/**
 * The finding's starter questions: null while they are being written, empty
 * when there are none. Any failure is "none": they are an offer, not an
 * answer, and a project with no model configured for them must not put an
 * error on a finding that is perfectly readable without one.
 */
export function useSuggestedQuestions(projectId: string, kind: FindingKind, findingId: string): string[] | null {
  // Kept with the finding they are for, so stepping to the next finding
  // shows none rather than the last one's until its own arrive.
  const key = `${projectId}:${kind}:${findingId}`;
  const [got, setGot] = useState<{ key: string; questions: string[] } | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .getAskSuggestions(projectId, { type: kind, id: findingId })
      .then((response) => {
        if (!cancelled) setGot({ key, questions: response?.questions ?? [] });
      })
      .catch(() => {
        if (!cancelled) setGot({ key, questions: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, kind, findingId, key]);
  return got?.key === key ? got.questions : null;
}

export default function SuggestedQuestions({
  projectId,
  kind,
  findingId,
  onPick,
}: {
  projectId: string;
  kind: FindingKind;
  findingId: string;
  /**
   * Where picking a question leads. Omitted — the finding's own page — it
   * opens a new chat anchored to the finding and asks it there. Given — the
   * seeded chat itself — the question is asked in the conversation already
   * on screen, which is what the app does with the same card.
   */
  onPick?: (question: string) => void;
}) {
  const questions = useSuggestedQuestions(projectId, kind, findingId);

  if (questions !== null && questions.length === 0) return null;

  if (questions === null) {
    return (
      <p data-testid="b-suggested-questions" style={{ margin: '14px 0 0', fontSize: 14, color: 'var(--dbx-text-tertiary)' }}>
        Thinking of good questions…
      </p>
    );
  }
  // Pills, as everywhere else (Can, 22 Dec), with no card around them.
  return (
    <QuestionPills
      label="Suggested questions"
      questions={questions}
      onPick={onPick}
      hrefOf={(question) => businessRoutes.askAbout({ type: kind, id: findingId, question, projectId })}
      testId="b-suggested-questions"
      itemTestId="b-suggested-question"
      style={{ margin: '14px 0 24px' }}
    />
  );
}
