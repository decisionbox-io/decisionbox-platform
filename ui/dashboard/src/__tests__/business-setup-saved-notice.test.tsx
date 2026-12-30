/**
 * @jest-environment jsdom
 */
// After "Save and finish later" on a project waiting for its data, the next
// page says where to find it again (getting-started design, D1).
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import SetupSavedNotice, { rememberSaved } from '@/components/business/setup/SetupSavedNotice';

beforeEach(() => sessionStorage.clear());

it('says the project is saved and how to finish it, once', () => {
  rememberSaved('Warehouse test');
  const { unmount } = render(<SetupSavedNotice />);
  expect(screen.getByTestId('b-setup-saved')).toHaveTextContent(
    'Warehouse test is saved. To finish it, open the project menu and choose New project.',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByTestId('b-setup-saved')).not.toBeInTheDocument();
  unmount();
  render(<SetupSavedNotice />);
  expect(screen.queryByTestId('b-setup-saved')).not.toBeInTheDocument();
});

it('shows nothing when nothing was put aside', () => {
  render(<SetupSavedNotice />);
  expect(screen.queryByTestId('b-setup-saved')).not.toBeInTheDocument();
});
