/**
 * @jest-environment jsdom
 */
// A table list that fails after the save keeps the list's own words: the
// failure is often not the connection (review of the getting-started words).
import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ConnectStep from '@/components/business/setup/ConnectStep';

const LIST_ERROR = 'could not list the warehouse’s tables; check the data source’s connection and any table-filter policy on it';

jest.mock('@/lib/api', () => ({
  api: {
    getProject: () => Promise.resolve({ id: 'p1', warehouse: { provider: '', datasets: [] } }),
    listWarehouseProviders: () => Promise.resolve([{ id: 'postgres', name: 'PostgreSQL', config_fields: [], auth_methods: [] }]),
    listSecrets: () => Promise.resolve([]),
  },
}));
jest.mock('@/lib/business/project-setup-api', () => ({
  ...jest.requireActual('@/lib/business/project-setup-api'),
  projectSetupApi: { keypair: jest.fn(() => new Promise(() => {})), start: jest.fn() },
}));
jest.mock('@/lib/discovery-scope-api', () => ({
  discoveryScopeApi: { listAvailableTables: () => Promise.reject(new Error(LIST_ERROR)) },
}));
// The form saves at once, with a connection test that passed.
jest.mock('@/components/business/setup/ConnectionForm', () => {
  const actual = jest.requireActual('@/components/business/setup/ConnectionForm');
  return {
    ...actual,
    __esModule: true,
    default: function Form({ onSaved }: { onSaved: (r: unknown) => void }) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { useEffect } = require('react');
      useEffect(() => onSaved({ success: true }), []); // eslint-disable-line react-hooks/exhaustive-deps
      return null;
    },
  };
});

it('shows a failed table list in its own words, not as a bad connection', async () => {
  render(
    <MantineProvider>
      <ConnectStep projectId="p1" source="postgres" egressIps={[]} onStarted={jest.fn()} />
    </MantineProvider>,
  );
  await act(async () => {});
  await act(async () => {});
  const row = screen.getByTestId('b-setup-test-tables');
  expect(row).toHaveTextContent(LIST_ERROR);
  expect(row).not.toHaveTextContent('We couldn’t connect');
});
