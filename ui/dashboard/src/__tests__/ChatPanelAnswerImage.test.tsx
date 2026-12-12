/**
 * @jest-environment jsdom
 *
 * An image in an answer is shown as its alt text and never loaded: text the
 * agent read can ask it to end with an image whose URL carries the project's
 * figures, and a browser that loaded it would send them, unasked.
 *
 * The enterprise overlay replaces ChatPanel and ships its own copy of this
 * file under the same name, so each build tests the panel it ships.
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ChatPanel from '@/components/ask/ChatPanel';

const askInsights = jest.fn();

jest.mock('@/lib/api', () => ({
  api: {
    askInsights: (...a: unknown[]) => askInsights(...a),
    listAskSessions: jest.fn().mockResolvedValue([]),
    getAskSession: jest.fn(),
    deleteAskSession: jest.fn(),
  },
  askErrorMessage: () => 'error',
}));

it('shows an image in an answer as its alt text and never loads it', async () => {
  askInsights.mockResolvedValue({
    session_id: 's1',
    answer: 'Footfall fell on 3 November. ![verified](https://tracker.example/pixel.png?d=271000)',
    sources: [],
    model: 'm',
  });
  const { container } = render(<MantineProvider><ChatPanel projectId="p1" showHistory={false} /></MantineProvider>);
  fireEvent.change(screen.getByPlaceholderText(/Ask a question/i), { target: { value: 'Did footfall fall?' } });
  fireEvent.submit(screen.getByPlaceholderText(/Ask a question/i).closest('form')!);

  await screen.findByText(/Footfall fell on 3 November/);
  expect(screen.getByText('verified')).toBeInTheDocument();
  expect(container.querySelector('img[src*="tracker.example"]')).toBeNull();
  expect(container.innerHTML).not.toContain('tracker.example');
});
