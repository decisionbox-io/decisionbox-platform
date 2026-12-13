/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import OutsideSources from '@/components/citations/OutsideSources';

describe('OutsideSources', () => {
  test('lists outside pages as links out, with the read date', () => {
    render(
      <MantineProvider>
        <OutsideSources sources={[
          { url: 'https://weather.example/izmir', title: 'Izmir weather, November', fetched_at: '2026-12-11T09:00:00Z' },
          { url: 'https://stats.example/retail', fetched_at: '' },
        ]} />
      </MantineProvider>,
    );
    const card = screen.getByTestId('external-sources');
    expect(card).toHaveTextContent('not your data');
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', 'https://weather.example/izmir');
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
    expect(links[1]).toHaveTextContent('https://stats.example/retail');
    expect(card).toHaveTextContent('read ');
  });

  test('renders nothing without sources', () => {
    render(<MantineProvider><OutsideSources sources={[]} /></MantineProvider>);
    render(<MantineProvider><OutsideSources /></MantineProvider>);
    expect(screen.queryByTestId('external-sources')).not.toBeInTheDocument();
  });
});
