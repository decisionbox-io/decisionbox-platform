'use client';

// Questions to start a conversation, as cards of their own in the Feed (Can,
// 23 Dec: "distribute a few questions to make a richer content in the feed
// ... a new type of card"). The questions are the project's, written once
// per learning session and stored; the Feed's server places the cards
// (bots/feed). A pill opens a new chat that asks it.

import { IconMessageCircle } from '@tabler/icons-react';
import { QuestionPills } from '@/components/business/chat/QuestionPills';
import { FeedHead } from '@/components/business/home/FeedParts';
import { businessRoutes } from '@/lib/business/routes';

export function FeedQuestionsCard({ questions, projectId }: { questions: string[]; projectId: string }) {
  return (
    <article data-testid="b-feed-questions" className="dbx-b-panel dbx-b-feedcard">
      <FeedHead icon={<IconMessageCircle size={16} />} kind="questions" label="Start a conversation" />
      <QuestionPills
        questions={questions}
        style={{ marginTop: 10 }}
        hrefOf={(q) => businessRoutes.askQuestion(q, projectId)}
        testId="b-feed-questions-pills"
        itemTestId="b-feed-question"
      />
    </article>
  );
}
