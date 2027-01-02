/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import ChartCard, { serializeChartSvg } from '@/components/projects/ChartCard';
import type { ChartSpec } from '@/lib/ask-api';

const bar: ChartSpec = {
  type: 'bar',
  title: 'Revenue',
  source_step_id: 'q2',
  x: { field: 'month', type: 'category' },
  y: [{ field: 'revenue', label: 'Revenue' }],
  data: [
    { month: '2024-01', revenue: 100 },
    { month: '2024-02', revenue: 150 },
  ],
};

describe('ChartCard', () => {
  it('renders the title, the source step, and a chart↔table toggle', () => {
    render(<ChartCard spec={bar} />);
    expect(screen.getByText('Revenue')).toBeInTheDocument();
    expect(screen.getByText('source q2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show as table' })).toBeInTheDocument();
  });

  it('toggles to a table showing the exact underlying cells', () => {
    render(<ChartCard spec={bar} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show as table' }));
    // The table renders the grounded cells verbatim.
    expect(screen.getByText('2024-01')).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByText('150')).toBeInTheDocument();
    // The toggle label flips.
    expect(screen.getByRole('button', { name: 'Show as chart' })).toBeInTheDocument();
  });

  it('renders each non-kpi type without throwing', () => {
    for (const type of ['bar', 'line', 'area', 'scatter', 'pie'] as const) {
      const { unmount } = render(<ChartCard spec={{ ...bar, type }} />);
      expect(screen.getByText('Revenue')).toBeInTheDocument();
      unmount();
    }
  });

  it('formats a currency KPI compactly (17392162956 → $17.39B)', () => {
    const kpi: ChartSpec = {
      type: 'kpi',
      source_step_id: 'q1',
      kpi: { value: 17392162956.07, unit: 'USD', format: 'currency', value_field: 'total' },
    };
    render(<ChartCard spec={kpi} />);
    expect(screen.getByText('$17.39B')).toBeInTheDocument();
    expect(screen.queryByText(/17392162956/)).not.toBeInTheDocument();
  });

  it('offers an export menu (copy / png / svg) on a chart, opened from the header', () => {
    render(<ChartCard spec={bar} />);
    const btn = screen.getByRole('button', { name: 'Export chart' });
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(screen.getByRole('menuitem', { name: 'Copy image' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Download PNG' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Download SVG' })).toBeInTheDocument();
  });

  it('has no export menu on a KPI (nothing to rasterize)', () => {
    const kpi: ChartSpec = { type: 'kpi', source_step_id: 'q1', kpi: { value: 5, value_field: 'c' } };
    render(<ChartCard spec={kpi} />);
    expect(screen.queryByRole('button', { name: 'Export chart' })).not.toBeInTheDocument();
  });

  it('renders a KPI value with no toggle', () => {
    const kpi: ChartSpec = {
      type: 'kpi',
      source_step_id: 'q1',
      kpi: { value: 460, unit: 'USD', delta: 60, delta_field: 'prev', value_field: 'total' },
    };
    render(<ChartCard spec={kpi} />);
    expect(screen.getByText(/460/)).toBeInTheDocument();
    expect(screen.getByText(/\+60/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show as/ })).not.toBeInTheDocument();
  });

  it('uses the caption as the figure aria-label', () => {
    const { container } = render(<ChartCard spec={{ ...bar, caption: 'Q1 revenue trend' }} />);
    expect(container.querySelector('figure')?.getAttribute('aria-label')).toBe('Q1 revenue trend');
  });

  it('handles dotted column names and shows verbatim values in the table', () => {
    const dotted: ChartSpec = {
      type: 'bar',
      title: 'Totals',
      source_step_id: 'q1',
      x: { field: 'orders.month' },
      y: [{ field: 'orders.total' }],
      data: [{ 'orders.month': '2024-01', 'orders.total': 0.00001 }],
    };
    render(<ChartCard spec={dotted} />);
    // Renders without throwing (synthetic Recharts keys avoid the dot-path trap).
    expect(screen.getByText('Totals')).toBeInTheDocument();
    // The table shows the exact grounded value, not a rounded 0.
    fireEvent.click(screen.getByRole('button', { name: 'Show as table' }));
    expect(screen.getByText('0.00001')).toBeInTheDocument();
  });

  // The chart-type set is closed server-side, so a type this build cannot draw
  // means the agent is newer than the dashboard. That falls back to the data
  // table, which has no Recharts svg — offering Export there would be a menu
  // whose every action silently no-ops.
  it('offers no export for a chart type it cannot draw (falls back to a table)', () => {
    render(<ChartCard spec={{ ...bar, type: 'heatmap' as ChartSpec['type'] }} />);
    expect(screen.queryByRole('button', { name: 'Export chart' })).not.toBeInTheDocument();
    expect(screen.getByText('2024-01')).toBeInTheDocument(); // the table fallback still renders
  });

  it('renders nothing for a malformed spec (no throw)', () => {
    const { container } = render(<ChartCard spec={{ type: 'bar', source_step_id: 'q1' } as ChartSpec} />);
    expect(container).toBeEmptyDOMElement();
  });
});

// Recharts needs real layout, which jsdom does not provide, so the export path
// is exercised against a hand-built fixture mirroring the DOM Recharts emits:
// the plot is the DIRECT child of .recharts-wrapper, and every legend swatch is
// ALSO an `svg.recharts-surface`, nested under .recharts-legend-wrapper.
describe('serializeChartSvg', () => {
  const PLOT = '<svg class="recharts-surface" width="792" height="300">'
    + '<rect class="recharts-bar-rectangle" /></svg>';
  const LEGEND = '<div class="recharts-legend-wrapper"><ul class="recharts-default-legend">'
    + '<li class="recharts-legend-item">'
    + '<svg class="recharts-surface" aria-label="Revenue legend icon" width="14" height="14" />'
    + '</li></ul></div>';

  function wrapper(inner: string): HTMLElement {
    const host = document.createElement('div');
    host.innerHTML = `<div class="recharts-wrapper">${inner}</div>`;
    return host;
  }

  // The regression: with the legend ahead of the plot, a bare
  // querySelector('svg') returns the 14x14 swatch and the export becomes a
  // solid-colour square instead of the chart.
  it('serializes the plot, not a legend swatch that precedes it', () => {
    const out = serializeChartSvg(wrapper(LEGEND + PLOT));
    expect(out).toContain('recharts-bar-rectangle');
    expect(out).not.toContain('legend icon');
  });

  it('serializes the plot when the legend follows it', () => {
    const out = serializeChartSvg(wrapper(PLOT + LEGEND));
    expect(out).toContain('recharts-bar-rectangle');
    expect(out).not.toContain('legend icon');
  });

  it('makes the export self-contained (xmlns, size, white background)', () => {
    const out = serializeChartSvg(wrapper(PLOT))!;
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toMatch(/<rect[^>]*fill="#ffffff"/);
    expect(out).toMatch(/width="\d+"/);
  });

  // Table view and KPI cards have no plot to serialize; returning null keeps the
  // export a no-op rather than emitting a wrong image.
  it('returns null when there is no chart surface', () => {
    expect(serializeChartSvg(wrapper(LEGEND))).toBeNull();
    const table = document.createElement('div');
    table.innerHTML = '<table><tr><td>100</td></tr></table>';
    expect(serializeChartSvg(table)).toBeNull();
    expect(serializeChartSvg(null)).toBeNull();
  });
});

// The exported image has to stand on its own: the title, legend and caption are
// card chrome that lives OUTSIDE the Recharts svg, so serializeChartSvg redraws
// them around the nested plot. A pie is the motivating case — its categories
// appear only in the legend, so an export without one is unreadable.
describe('serializeChartSvg composition', () => {
  const PLOT = '<svg class="recharts-surface" width="792" height="300">'
    + '<rect class="recharts-bar-rectangle" /></svg>';
  const legendItem = (label: string, icon: string) =>
    `<li class="recharts-legend-item">${icon}`
    + `<span class="recharts-legend-item-text" style="color: rgb(76, 120, 168)">${label}</span></li>`;
  const FILL_ICON = '<path class="recharts-legend-icon" fill="#4C78A8" stroke="none" d="M0,4h32v24h-32z"/>';
  const LINE_ICON = '<path class="recharts-legend-icon" fill="none" stroke="#4C78A8" d="M0,16h10"/>';
  const legendOf = (...items: string[]) =>
    `<div class="recharts-legend-wrapper"><ul class="recharts-default-legend">${items.join('')}</ul></div>`;

  function card(inner: string): HTMLElement {
    const host = document.createElement('div');
    host.innerHTML = `<div class="recharts-wrapper">${inner}</div>`;
    return host;
  }
  const attr = (svg: string, name: string) =>
    Number(new RegExp(`^<svg[^>]*\\b${name}="(\\d+)"`).exec(svg)?.[1]);
  const texts = (svg: string) =>
    [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(m => m[1]);

  it('draws the title and the caption around the plot', () => {
    const out = serializeChartSvg(card(PLOT), { title: 'Revenue by Country', caption: 'USA leads.' })!;
    expect(texts(out)).toEqual(expect.arrayContaining(['Revenue by Country', 'USA leads.']));
    expect(out).toContain('recharts-bar-rectangle'); // plot still nested inside
  });

  it('grows the canvas to fit the chrome instead of overlapping the plot', () => {
    const bare = serializeChartSvg(card(PLOT))!;
    const full = serializeChartSvg(card(PLOT + legendOf(legendItem('Revenue', FILL_ICON))), {
      title: 'Revenue by Country',
      caption: 'USA leads.',
    })!;
    expect(attr(full, 'width')).toBe(attr(bare, 'width'));   // width tracks the plot
    expect(attr(full, 'height')).toBeGreaterThan(attr(bare, 'height'));
  });

  it('wraps a long caption onto multiple lines', () => {
    const caption = 'USA leads with $523 in total invoice revenue, followed by Canada '
      + 'at $304 and France at $195, with the remaining markets trailing well behind.';
    const out = serializeChartSvg(card(PLOT), { caption })!;
    const lines = texts(out);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join(' ')).toBe(caption); // wrapped, not truncated
  });

  it('renders a filled chip for bar/area/pie legend icons', () => {
    const out = serializeChartSvg(card(PLOT + legendOf(legendItem('Revenue', FILL_ICON))))!;
    expect(out).toMatch(/<rect[^>]*fill="#4C78A8"/);
    expect(out).not.toContain('<circle');
    expect(texts(out)).toContain('Revenue');
  });

  // A line chart's icon is stroked, not filled, so reading `fill` alone yields
  // "none" and the swatch disappears.
  it('renders a line-and-dot glyph for stroked (line/scatter) legend icons', () => {
    const out = serializeChartSvg(card(PLOT + legendOf(legendItem('Revenue', LINE_ICON))))!;
    expect(out).toMatch(/<line[^>]*stroke="#4C78A8"/);
    expect(out).toMatch(/<circle[^>]*fill="#4C78A8"/);
    expect(out).not.toContain('fill="none"');
  });

  it('tints the legend label with the series colour, as the card does', () => {
    const out = serializeChartSvg(card(PLOT + legendOf(legendItem('Revenue', FILL_ICON))))!;
    expect(out).toMatch(/<text[^>]*fill="rgb\(76, 120, 168\)"[^>]*>Revenue<\/text>/);
  });

  it('centres the legend row under the plot', () => {
    const out = serializeChartSvg(card(PLOT + legendOf(legendItem('Revenue', FILL_ICON))))!;
    // The glyph chip is the only rect whose first attribute is x (the page
    // background rect starts with width, and `rx="2"` must not match here).
    const swatchX = Number(/<rect x="([\d.]+)"/.exec(out)?.[1]);
    // Left-aligned would sit at the 16px pad; centred is far to the right of it.
    expect(swatchX).toBeGreaterThan(200);
  });

  it('escapes markup-significant characters in text and attributes', () => {
    const out = serializeChartSvg(card(PLOT), { title: 'R&D <top> "picks"' })!;
    expect(out).toContain('R&amp;D &lt;top&gt; &quot;picks&quot;');
    expect(out).not.toContain('<top>');
  });

  it('gives the standalone image an accessible name', () => {
    const out = serializeChartSvg(card(PLOT), { title: 'Revenue', caption: 'USA leads.' })!;
    expect(out).toContain('role="img"');
    expect(out).toContain('<title>USA leads.</title>'); // caption preferred over title
  });

  // ChartSpec allows a chart with neither title nor caption; the figure already
  // names those "<type> chart", and a role="img" with no name is worse than none.
  it('falls back to the figure’s name when the chart has no title or caption', () => {
    const out = serializeChartSvg(card(PLOT), { alt: 'scatter chart' })!;
    expect(out).toContain('<title>scatter chart</title>');
  });
});
