/**
 * @jest-environment jsdom
 */
// One chat screen, two conversations. The page's whole job in playbook mode is
// to say which one this is and to pass the parameter down.
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import AskPage from '@/app/projects/[id]/ask/page';

let params = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'p1' }),
  useSearchParams: () => params,
}));
jest.mock('@/lib/api', () => ({
  api: { getProject: jest.fn().mockResolvedValue({ name: 'Acme' }) },
}));
jest.mock('@/components/layout/AppShell', () => ({
  __esModule: true,
  default: ({ children, breadcrumb }: { children: React.ReactNode; breadcrumb?: { label: string }[] }) => (
    <div>
      <div data-testid="breadcrumb">{(breadcrumb || []).map(b => b.label).join(' / ')}</div>
      {children}
    </div>
  ),
}));
// The mock records its mount count so the keying assertion can see a remount
// rather than a prop change.
let mounts = 0;
jest.mock('@/components/ask/ChatPanel', () => ({
  __esModule: true,
  default: (props: { surface?: string; datasourceId?: string }) => {
    mounts++;
    return <div data-testid="chat-panel" data-surface={props.surface ?? ''} data-datasource={props.datasourceId ?? ''} />;
  },
}));

function wrap() {
  return render(<MantineProvider><AskPage /></MantineProvider>);
}

describe('Ask page', () => {
  it('is the Ask conversation by default', async () => {
    params = new URLSearchParams();
    wrap();
    expect(screen.getByText('Ask Your Insights')).toBeInTheDocument();
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-surface', 'ask');
    await waitFor(() => expect(screen.getByTestId('breadcrumb')).toHaveTextContent('Acme / Assistant'));
  });

  it('switches to the Playbook editor on ?surface=playbook', async () => {
    params = new URLSearchParams('surface=playbook&datasource=wh_sales');
    wrap();
    expect(screen.getByText('Edit the Playbook by chat')).toBeInTheDocument();
    expect(screen.getByText(/Every change is a proposal you approve/i)).toBeInTheDocument();
    const panel = screen.getByTestId('chat-panel');
    expect(panel).toHaveAttribute('data-surface', 'playbook');
    expect(panel).toHaveAttribute('data-datasource', 'wh_sales');
    // The breadcrumb leads back to the Playbook the conversation edits.
    await waitFor(() => expect(screen.getByTestId('breadcrumb')).toHaveTextContent('Acme / Playbook / Playbook: edit by chat'));
  });

  // A malformed parameter must not open a different conversation than the user
  // meant, and the safe direction is Ask.
  it('treats an unknown surface as Ask', () => {
    params = new URLSearchParams('surface=playbooks');
    wrap();
    expect(screen.getByText('Ask Your Insights')).toBeInTheDocument();
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-surface', 'ask');
  });
});

// Navigating between Ask and the Playbook editor changes only the query
// string, so React would otherwise keep the same panel — and with it the
// session id and the messages of the conversation the user just left, under a
// heading that now says something else.
describe('Ask page — switching modes', () => {
  it('remounts the panel when the surface changes', () => {
    params = new URLSearchParams();
    const { rerender } = wrap();
    const before = mounts;
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-surface', 'ask');

    params = new URLSearchParams('surface=playbook&datasource=wh_sales');
    rerender(<MantineProvider><AskPage /></MantineProvider>);

    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-surface', 'playbook');
    expect(mounts).toBeGreaterThan(before);
  });
});
