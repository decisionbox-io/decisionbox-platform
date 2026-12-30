/**
 * @jest-environment jsdom
 */
// Resuming a project saved on one data source from another's form names the
// saved one instead of a bare refusal (getting-started design, D3).
import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import ConnectStep from '@/components/business/setup/ConnectStep';

const keypair = jest.fn();
jest.mock('@/lib/api', () => ({
  api: {
    getProject: () => Promise.resolve({ id: 'p1', warehouse: { provider: 'postgres', datasets: [] } }),
    listWarehouseProviders: () =>
      Promise.resolve([
        { id: 'snowflake', name: 'Snowflake', config_fields: [], auth_methods: [] },
        { id: 'postgres', name: 'PostgreSQL', config_fields: [], auth_methods: [] },
      ]),
    listSecrets: () => Promise.resolve([]),
  },
}));
jest.mock('@/lib/business/project-setup-api', () => ({
  ...jest.requireActual('@/lib/business/project-setup-api'),
  projectSetupApi: { keypair: (...a: unknown[]) => keypair(...a), start: jest.fn() },
}));

it('names the source the project is saved on, and makes no key for another', async () => {
  render(
    <MantineProvider>
      <ConnectStep projectId="p1" source="snowflake" egressIps={[]} onStarted={jest.fn()} />
    </MantineProvider>,
  );
  await act(async () => {});
  expect(screen.getByTestId('b-setup-elsewhere')).toHaveTextContent(
    'This project is already connected to PostgreSQL. Choose PostgreSQL on the left to finish setting it up.',
  );
  expect(keypair).not.toHaveBeenCalled();
  expect(screen.getByTestId('b-setup-once')).toHaveTextContent('You only do this once. If a colleague looks after this, send them the steps.');
});
