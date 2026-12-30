/**
 * @jest-environment jsdom
 */
// A new project from the business view (Can, 25 Dec 2026): the sources in the
// mockup's order, the read-only scripts, the steps to a colleague without a
// credential, and "DecisionBox is learning your work" from what the workspace
// stored.
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ProviderMeta } from '@/lib/api';
import { projectSources, type ProjectSetup } from '@/lib/business/project-setup-api';
import { setupScript } from '@/lib/business/setup-scripts';
import { colleagueMail } from '@/components/business/setup/ConnectStep';
import LearningScreen from '@/components/business/setup/LearningScreen';

jest.mock('@/components/business/bots/BotAvatar', () => ({ AssistantAvatar: () => <span data-testid="avatar" /> }));

const provider = (id: string, shape?: string): ProviderMeta => ({ id, name: id, description: '', config_fields: [], shape } as ProviderMeta);

describe('the sources a new project can start from', () => {
  it('leaves out a cube and puts the rest in the mockup’s order', () => {
    const got = projectSources([provider('qlik'), provider('ga4', 'cube'), provider('postgres'), provider('newone'), provider('snowflake')]);
    expect(got.map((p) => p.id)).toEqual(['snowflake', 'postgres', 'qlik', 'newone']);
  });
});

describe('the read-only script', () => {
  it('puts the key we made in the Snowflake script, and grants reading only', () => {
    const s = setupScript('snowflake', 'Snowflake', { publicKey: 'MIIBIjAN', database: 'retail' })!;
    expect(s.where).toBe('Run this in Snowflake');
    expect(s.text).toContain("RSA_PUBLIC_KEY = 'MIIBIjAN'");
    expect(s.text).toContain('GRANT SELECT ON ALL TABLES IN DATABASE retail');
    expect(s.text).not.toMatch(/GRANT (INSERT|UPDATE|DELETE|ALL)/);
  });

  it('has one for each SQL source we have, and none for a source it does not know', () => {
    for (const id of ['snowflake', 'bigquery', 'databricks', 'redshift', 'postgres', 'mssql', 'oracle', 'hana', 'qlik']) {
      expect(setupScript(id, id)).not.toBeNull();
    }
    expect(setupScript('powerbi', 'Power BI')).toBeNull();
  });

  it('sends a colleague the script and the firewall address, never a credential', () => {
    const href = decodeURIComponent(colleagueMail('Snowflake', 'CREATE ROLE decisionbox_read;', ['account', 'warehouse'], ['203.0.113.7']));
    expect(href).toContain('CREATE ROLE decisionbox_read;');
    expect(href).toContain('203.0.113.7');
    expect(href).toContain('Then send me account, warehouse');
    expect(href).not.toMatch(/password|private key/i);
  });
});

const setup = (over: Partial<ProjectSetup>): ProjectSetup => ({
  project_id: 'p1',
  name: 'Store sales',
  start: 'files',
  step: 'playbook',
  status: 'running',
  understood: [],
  ...over,
});

describe('DecisionBox is learning your work', () => {
  it('shows what was understood and what it is doing now', () => {
    render(
      <LearningScreen
        setup={setup({ understood: [{ key: 'summary', title: 'What your files hold', detail: 'Daily sales for 12 stores.' }], current: 'Writing your playbook' })}
        onRetry={jest.fn()}
        onMeet={jest.fn()}
      />,
    );
    expect(screen.getByText('DecisionBox is learning your work from your files')).toBeInTheDocument();
    expect(screen.getAllByTestId('b-setup-understood-line')).toHaveLength(1);
    expect(screen.getByText('Daily sales for 12 stores.')).toBeInTheDocument();
    expect(screen.getByTestId('b-setup-current')).toHaveTextContent('Writing your playbook');
    expect(screen.queryByTestId('b-setup-meet')).not.toBeInTheDocument();
  });

  it('offers the bots once the playbook is in', () => {
    const onMeet = jest.fn();
    render(<LearningScreen setup={setup({ step: 'first_session' })} onRetry={jest.fn()} onMeet={onMeet} />);
    fireEvent.click(screen.getByTestId('b-setup-meet'));
    expect(onMeet).toHaveBeenCalled();
  });

  it('says what failed, with Try again', () => {
    const onRetry = jest.fn();
    render(<LearningScreen setup={setup({ status: 'failed', error: 'Reading your files failed.' })} onRetry={onRetry} onMeet={jest.fn()} />);
    expect(screen.getByTestId('b-setup-failed')).toHaveTextContent('Reading your files failed.');
    fireEvent.click(screen.getByTestId('b-setup-retry'));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('the steps, after the cloud portal’s Workspace step', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Stepper } = require('@/components/business/setup/SetupFrame');
  it('marks the steps before the current one done', () => {
    render(<Stepper labels={['Workspace', 'Connect data', 'Learn your work', 'Meet your bots']} at={1} />);
    const items = screen.getByTestId('b-setup-stepper').querySelectorAll('li');
    expect([...items].map((li) => li.getAttribute('data-state'))).toEqual(['done', 'current', 'next', 'next']);
  });
});
