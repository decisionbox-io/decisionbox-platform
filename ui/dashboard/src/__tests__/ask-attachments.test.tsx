/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { AttachmentChips, SentFiles } from '@/components/ask/AttachmentsBar';
import { useAttachments, type UseAttachments } from '@/components/ask/useAttachments';
import type { AskAttachment } from '@/lib/ask-attachments-api';

const upload = jest.fn();
const list = jest.fn();
jest.mock('@/lib/ask-attachments-api', () => {
  const actual = jest.requireActual('@/lib/ask-attachments-api');
  return {
    ...actual,
    askAttachmentsApi: {
      config: jest.fn().mockResolvedValue({
        enabled: true, max_files: 10, max_file_bytes: 50 << 20, max_session_bytes: 100 << 20, accept_extensions: ['.csv', '.pdf'],
      }),
      list: (...a: unknown[]) => list(...a),
      upload: (...a: unknown[]) => upload(...a),
      remove: jest.fn(),
    },
  };
});
const download = jest.fn().mockResolvedValue(undefined);
jest.mock('@/lib/reports-api', () => ({ downloadReport: (...a: unknown[]) => download(...a) }));

function file(id: string, name: string, message?: number): AskAttachment {
  return { id, project_id: 'p1', session_id: 's1', name, kind: 'csv', content_type: 'text/csv', size: 2048, sha256: '', created_at: '', message };
}

function bar(files: AskAttachment[]): UseAttachments {
  return {
    available: true, config: null, files, unsent: files.filter((f) => f.message === undefined),
    sentWith: (i) => files.filter((f) => f.message === i), markSent: () => {}, pending: [], error: null,
    clearError: () => {}, add: async () => {}, remove: async () => {},
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  list.mockResolvedValue([]);
});

describe('attachment chips', () => {
  it('shows in the composer only the files waiting for the next question', () => {
    render(<MantineProvider><AttachmentChips attachments={bar([file('a', 'sent.csv', 0), file('b', 'waiting.csv')])} /></MantineProvider>);
    expect(screen.getByText('waiting.csv')).toBeInTheDocument();
    expect(screen.queryByText('sent.csv')).not.toBeInTheDocument();
    expect(screen.getByText('Sent with your next question:')).toBeInTheDocument();
  });

  it('shows under a question the files it was sent with, each downloadable', () => {
    render(<MantineProvider><SentFiles files={[file('a', 'budget.csv', 0)]} projectId="p1" sessionId="s1" /></MantineProvider>);
    fireEvent.click(screen.getByTestId('ask-sent-file'));
    expect(download).toHaveBeenCalledWith('/api/v1/projects/p1/ask/sessions/s1/attachments/a/download', 'budget.csv');
  });

  it('shows nothing for a question sent without files', () => {
    const { container } = render(<MantineProvider><SentFiles files={[]} projectId="p1" sessionId="s1" /></MantineProvider>);
    expect(container.querySelector('[data-testid="ask-sent-files"]')).toBeNull();
  });
});

describe('useAttachments', () => {
  it('sends a second file dropped on a new chat to the conversation the first one started', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    upload
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({ session_id: 's1', attachment: file('b', 'b.csv') });
    const started = jest.fn();
    const { result } = renderHook(() => useAttachments({ projectId: 'p1', sessionId: null, onSessionStarted: started }));
    await waitFor(() => expect(result.current.available).toBe(true));

    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.add([new File(['a'], 'a.csv')]);
      second = result.current.add([new File(['b'], 'b.csv')]);
    });
    // The second upload must not start while the first is out: it would
    // start a conversation of its own.
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst({ session_id: 's1', attachment: file('a', 'a.csv') });
      await first;
      await second;
    });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[0][1]).toBeNull();
    expect(upload.mock.calls[1][1]).toBe('s1');
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('moves the waiting files onto the question being sent', async () => {
    list.mockResolvedValue([file('a', 'a.csv')]);
    const { result } = renderHook(() => useAttachments({ projectId: 'p1', sessionId: 's1', onSessionStarted: () => {} }));
    await waitFor(() => expect(result.current.unsent).toHaveLength(1));
    act(() => result.current.markSent(0));
    expect(result.current.unsent).toHaveLength(0);
    expect(result.current.sentWith(0).map((f) => f.name)).toEqual(['a.csv']);
  });
});

describe('filesUsedLine', () => {
  const { filesUsedLine } = jest.requireActual('@/lib/ask-attachments-api');
  const names = ['pricing-policy.docx', 'budget.xlsx', 'chart.png', 'terms.pdf'];
  const run = (code: string, error?: string) => ({ round: 1, name: 'run_python', args: { code }, error });

  it('names the files the code read', () => {
    expect(filesUsedLine([run("dbxfiles.text('pricing-policy.docx')")], names)).toBe('Read pricing-policy.docx');
    expect(filesUsedLine([run("open('/work/in/budget.xlsx')"), run("x='terms.pdf'")], names)).toBe('Read budget.xlsx and terms.pdf');
  });
  it('says it read the attached files when the code named none', () => {
    expect(filesUsedLine([run('print(dbxfiles.overview())')], names)).toBe('Read the attached files');
  });
  it('names a picture it looked at, and a rendered page as a page', () => {
    expect(filesUsedLine([{ round: 1, name: 'view_image', args: { path: 'in/chart.png' } }], names)).toBe('Looked at chart.png');
    expect(filesUsedLine([run("dbxfiles.render('terms.pdf', 1)"), { round: 2, name: 'view_image', args: { path: 'tmp/page-1.png' } }], names))
      .toBe('Read terms.pdf · Looked at a page');
  });
  it('says nothing for a turn that used no file, or only failed', () => {
    expect(filesUsedLine([{ round: 1, name: 'query_data', args: {} }], names)).toBe('');
    expect(filesUsedLine([run("open('budget.xlsx')", 'boom')], names)).toBe('');
  });
});
