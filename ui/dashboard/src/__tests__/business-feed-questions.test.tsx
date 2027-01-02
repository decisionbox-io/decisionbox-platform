/**
 * @jest-environment jsdom
 */
// A questions card in the Feed (Can, 23 Dec): the project's questions, as
// pills that open a new chat asking it. Which questions, and where the card
// goes, is the Feed's server's to say.
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { FeedQuestionsCard } from '@/components/business/home/FeedQuestions';

describe('a questions card', () => {
  it('says to start a conversation, and each question opens a new chat that asks it', () => {
    render(<FeedQuestionsCard questions={['Why Bursa?', 'Which city?']} projectId="p1" />);
    expect(screen.getByTestId('b-feed-questions')).toHaveTextContent('Start a conversation');
    const pills = screen.getAllByTestId('b-feed-question');
    expect(pills).toHaveLength(2);
    expect(pills[0]).toHaveAttribute('href', expect.stringMatching(/^\/b\/threads\/new\?q=Why%20Bursa%3F&p=p1&n=/));
  });
});
