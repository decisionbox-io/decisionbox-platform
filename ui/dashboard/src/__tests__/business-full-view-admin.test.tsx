/**
 * @jest-environment jsdom
 */
// Only admins may use the full view (21 Dec 2026): everyone else is always in
// the business view, so nothing there offers them the way across.
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import FullViewSwitch from '@/components/business/FullViewSwitch';
import FullViewOnly from '@/components/business/FullViewOnly';

let mockRole = { loading: false, isAdmin: true };
jest.mock('@/lib/role', () => ({ useRole: () => mockRole }));

describe('the way into the full view', () => {
  it('is offered to an admin', () => {
    mockRole = { loading: false, isAdmin: true };
    render(<FullViewSwitch />);
    expect(screen.getByTestId('b-full-view-switch')).toBeInTheDocument();
  });

  it('is not offered to anyone else, nor while the role is still loading', () => {
    mockRole = { loading: false, isAdmin: false };
    const { unmount } = render(<FullViewSwitch />);
    expect(screen.queryByTestId('b-full-view-switch')).not.toBeInTheDocument();
    unmount();
    mockRole = { loading: true, isAdmin: false };
    render(<FullViewSwitch />);
    expect(screen.queryByTestId('b-full-view-switch')).not.toBeInTheDocument();
  });

  it('tells a member who lands on a full-view page that only admins can open it', () => {
    mockRole = { loading: false, isAdmin: false };
    render(<FullViewOnly path="/projects/p1/playbook" />);
    expect(screen.getByTestId('b-needs-full-view')).toHaveTextContent('only admins can open');
    expect(screen.queryByTestId('b-full-view-switch')).not.toBeInTheDocument();
  });
});
