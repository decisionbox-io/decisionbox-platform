/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';

// Drive mode + CTA targets through a mocked capability context.
let mockCaps: {
  mode: 'cloud' | 'onprem';
  upgradeUrl: string;
  contactUrl: string;
  enabled: Record<string, boolean>;
  loading: boolean;
};
jest.mock('@/components/providers/CapabilitiesProvider', () => ({
  useCapabilities: () => mockCaps,
}));
jest.mock('next/navigation', () => ({ useParams: () => ({ id: 'p1' }) }));

function renderUpgrade(key: string) {
  return render(
    <MantineProvider>
      <FeatureUpgrade featureKey={key} />
    </MantineProvider>,
  );
}

beforeEach(() => {
  mockCaps = {
    mode: 'onprem',
    upgradeUrl: 'https://cloud.example/new',
    contactUrl: 'mailto:sales@decisionbox.io',
    enabled: {},
    loading: false,
  };
});

describe('FeatureUpgrade (#216)', () => {
  it('renders the feature summary + not-on-your-plan badge', () => {
    renderUpgrade('executive-summary');
    expect(screen.getByText('Executive Summaries')).toBeInTheDocument();
    expect(screen.getByText('Not on your plan')).toBeInTheDocument();
    // one of the registry bullets
    expect(screen.getByText(/links back to its source/i)).toBeInTheDocument();
  });

  it('on-prem CTA is "contact us" pointing at contactUrl', () => {
    renderUpgrade('executive-summary');
    const cta = screen.getByRole('link', { name: /contact us to upgrade/i });
    expect(cta).toHaveAttribute('href', 'mailto:sales@decisionbox.io');
  });

  it('cloud CTA is "create a new deployment" pointing at upgradeUrl', () => {
    mockCaps.mode = 'cloud';
    renderUpgrade('executive-summary');
    const cta = screen.getByRole('link', { name: /create a new deployment/i });
    expect(cta).toHaveAttribute('href', 'https://cloud.example/new');
  });

  it('renders a clear state for an unknown feature key', () => {
    renderUpgrade('does-not-exist');
    expect(screen.getByText('Unknown feature')).toBeInTheDocument();
  });
});
