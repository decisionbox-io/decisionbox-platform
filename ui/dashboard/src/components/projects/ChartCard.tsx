// ChartCard renders one grounded ChartSpec inline with an Ask answer, using
// Recharts. It offers a chart↔table toggle and falls back to a data table for a
// type it can't draw. Every value it plots came from a validated, hard-grounded
// query result (charts.ValidateGrounded server-side) — this component never
// computes numbers, only displays them. A malformed spec renders nothing rather
// than throwing.
'use client';

import { memo, useMemo, useRef, useState } from 'react';
import {
  BarChart, Bar, LineChart, Line, AreaChart, Area, PieChart, Pie, Cell,
  ScatterChart, Scatter, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import { IconChartBar, IconTable, IconDownload, IconCopy, IconPhoto, IconVectorTriangle, IconCheck } from '@tabler/icons-react';
import type { ChartSpec, ChartSeries } from '@/lib/ask-api';

// Categorical palette — concrete colors (matches the server SVG export so a
// chart looks the same in the dashboard and in an exported PDF).
const PALETTE = ['#4C78A8', '#F58518', '#54A24B', '#E45756', '#72B7B2', '#EECA3B', '#B279A2', '#FF9DA6'];
const CHART_HEIGHT = 300;

// The types ChartView draws with Recharts. Must stay in step with its switch —
// anything absent here falls through to the DataTable fallback.
const DRAWABLE_TYPES = new Set(['bar', 'line', 'area', 'scatter', 'pie']);

// num coerces a cell to a number for plotting, but preserves null/undefined as
// a GAP (Recharts skips null) — the validator allows null y cells and the SVG
// renderer treats them as gaps too. Coercing null to 0 would plot a real zero
// and change the data's meaning.
const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? v : Number(v);
};

// --- number formatting (presentation only; the table shows raw values) ---

const CURRENCY_SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', CNY: '¥', INR: '₹' };

// shortNum renders a number compactly: K/M/B/T suffixes for large magnitudes,
// thousands separators + ≤2 decimals otherwise — so 17392162956.07 → "17.39B".
function shortNum(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  const trim = (x: number) => String(parseFloat(x.toFixed(2)));
  if (a >= 1e12) return trim(v / 1e12) + 'T';
  if (a >= 1e9) return trim(v / 1e9) + 'B';
  if (a >= 1e6) return trim(v / 1e6) + 'M';
  if (a >= 1e3) return trim(v / 1e3) + 'K';
  return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

// formatValue applies a series/axis/kpi unit+format hint on top of shortNum:
// currency prefixes a symbol (or the code), percent appends %, else appends the
// unit. Falsy/non-numeric values pass through.
function formatValue(v: unknown, unit?: string, format?: string): string {
  if (v === null || v === undefined) return '';
  const n = typeof v === 'number' ? v : Number(v);
  if (Number.isNaN(n)) return String(v);
  const s = shortNum(n);
  if (format === 'currency') {
    const code = (unit || '').toUpperCase();
    const sym = code ? (CURRENCY_SYMBOL[code] ?? code + ' ') : '';
    return sym + s;
  }
  if (format === 'percent') return s + '%';
  return unit ? s + ' ' + unit : s;
}

interface SeriesKey {
  key: string;
  label: string;
  color: string;
  unit?: string;
  format?: string;
}

export default function ChartCard({ spec }: { spec: ChartSpec }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Build the render model once. Guard everything: a malformed spec returns a
  // null model and the card renders nothing rather than throwing.
  const model = useMemo(() => buildModel(spec), [spec]);
  if (!model) return null;

  const label = spec.caption || spec.title || `${spec.type} chart`;
  const canToggle = spec.type !== 'kpi';
  // Export the on-screen chart (WYSIWYG): serialize its Recharts <svg>, then
  // rasterize client-side for PNG/copy. Offered only for a type ChartView
  // actually draws — KPI has no chart svg, table view has no chart, and a type
  // this build cannot draw renders the DataTable fallback, which has no
  // .recharts-surface either. The type set is closed server-side, so that last
  // case means version skew: an agent newer than this dashboard. Without the
  // check the menu would be live and every action would silently no-op.
  const showExport = DRAWABLE_TYPES.has(spec.type) && view === 'chart';
  const fileBase = safeFileBase(spec.title || `${spec.type}-chart`);

  const onSvg = () => {
    const s = serializeChartSvg(bodyRef.current, { title: spec.title, caption: spec.caption, alt: label });
    setMenuOpen(false);
    if (s) downloadBlob(new Blob([s], { type: 'image/svg+xml' }), `${fileBase}.svg`);
  };
  const onPng = async () => {
    const s = serializeChartSvg(bodyRef.current, { title: spec.title, caption: spec.caption, alt: label });
    setMenuOpen(false);
    if (!s) return;
    try { downloadBlob(await svgToPngBlob(s), `${fileBase}.png`); } catch { /* export best-effort */ }
  };
  const onCopy = async () => {
    const s = serializeChartSvg(bodyRef.current, { title: spec.title, caption: spec.caption, alt: label });
    setMenuOpen(false);
    if (!s) return;
    try {
      // WebKit only honours clipboard.write during the click's transient user
      // activation, which awaiting the raster would spend. ClipboardItem takes a
      // Promise<Blob>, so hand it the pending raster and start the write inside
      // the activation window instead.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': svgToPngBlob(s) })]);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unsupported/denied — user can Download PNG instead */ }
  };

  return (
    <figure
      aria-label={label}
      style={{
        margin: 0,
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-md, 8px)',
        background: 'var(--db-bg-white)',
        padding: 12,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8, gap: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--db-text-primary)' }}>{spec.title || ''}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {spec.source_step_id && (
            <span style={{ fontSize: 11, color: 'var(--db-text-secondary)' }}>source {spec.source_step_id}</span>
          )}
          {canToggle && (
            <button
              type="button"
              onClick={() => setView(view === 'chart' ? 'table' : 'chart')}
              aria-label={view === 'chart' ? 'Show as table' : 'Show as chart'}
              title={view === 'chart' ? 'Show as table' : 'Show as chart'}
              style={pillStyle}
            >
              {view === 'chart' ? <IconTable size={13} /> : <IconChartBar size={13} />}
              {view === 'chart' ? 'Table' : 'Chart'}
            </button>
          )}
          {showExport && (
            <div style={{ position: 'relative' }}>
              <button type="button" onClick={() => setMenuOpen(o => !o)} aria-label="Export chart" title="Export chart" aria-haspopup="menu" aria-expanded={menuOpen} style={pillStyle}>
                {copied ? <IconCheck size={13} /> : <IconDownload size={13} />}
                {copied ? 'Copied' : 'Export'}
              </button>
              {menuOpen && (
                <>
                  <div onClick={() => setMenuOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 9 }} />
                  <div role="menu" style={{
                    position: 'absolute', right: 0, top: '120%', zIndex: 10, minWidth: 156, overflow: 'hidden',
                    background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)',
                    borderRadius: 8, boxShadow: '0 6px 20px rgba(0,0,0,0.12)',
                  }}>
                    <ExportItem icon={<IconCopy size={14} />} label="Copy image" onClick={onCopy} />
                    <ExportItem icon={<IconPhoto size={14} />} label="Download PNG" onClick={onPng} />
                    <ExportItem icon={<IconVectorTriangle size={14} />} label="Download SVG" onClick={onSvg} />
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {spec.type === 'kpi'
        ? <KpiView spec={spec} />
        : view === 'chart'
          ? <div ref={bodyRef}><ChartView spec={spec} model={model} /></div>
          : <DataTable rows={model.tableRows} columns={model.tableColumns} />}

      {spec.caption && (
        <figcaption style={{ marginTop: 8, fontSize: 12, color: 'var(--db-text-secondary)' }}>{spec.caption}</figcaption>
      )}
    </figure>
  );
}

const pillStyle: React.CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer',
  border: '1px solid var(--db-border-default)', background: 'var(--db-bg-muted)',
  borderRadius: 6, padding: '2px 8px', fontSize: 11, color: 'var(--db-text-secondary)',
};

function ExportItem({ icon, label, onClick }: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      style={{
        display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', cursor: 'pointer',
        border: 'none', background: 'transparent', padding: '8px 12px', fontSize: 12, color: 'var(--db-text-primary)',
      }}
      onMouseEnter={e => (e.currentTarget.style.background = 'var(--db-bg-muted)')}
      onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
    >
      {icon}{label}
    </button>
  );
}

// --- render model ---

interface Model {
  // Recharts treats a string dataKey with dots/brackets as an object path, so
  // chart data uses SYNTHETIC keys (__x, k0, k1…) that can't collide with a real
  // column name like "orders.total". Labels carry the human field names.
  xKey: string;
  data: Record<string, unknown>[]; // wide form for recharts, synthetic-keyed
  keys: SeriesKey[]; // key = synthetic, label = source field/series
  tableRows: Record<string, unknown>[]; // original long form (verbatim)
  tableColumns: string[];
}

function buildModel(spec: ChartSpec): Model | null {
  if (!spec || !spec.type) return null;

  if (spec.type === 'kpi') {
    if (!spec.kpi) return null;
    return { xKey: '__x', data: [], keys: [], tableRows: kpiRows(spec), tableColumns: kpiColumns(spec) };
  }

  const rows = Array.isArray(spec.data) ? spec.data : [];
  if (!spec.x?.field || !spec.y?.length || rows.length === 0) return null;
  const xf = spec.x.field;
  const xKey = '__x';
  const tableColumns = unionColumns(rows);

  if (spec.series_by) {
    // Pivot long → wide: one row per x value, one synthetic key per distinct
    // series value (using the single y measure).
    const measure = spec.y[0].field;
    const sb = spec.series_by;
    const byX = new Map<string, Record<string, unknown>>();
    const order: string[] = [];
    const synth = new Map<string, string>(); // series value -> synthetic key
    for (const row of rows) {
      const xv = String(row[xf]);
      if (!byX.has(xv)) { byX.set(xv, { [xKey]: row[xf] }); order.push(xv); }
      const sv = String(row[sb]);
      if (!synth.has(sv)) synth.set(sv, `k${synth.size}`);
      byX.get(xv)![synth.get(sv)!] = num(row[measure]);
    }
    // series_by pivots the single y[0] measure, so its unit/format apply to all.
    const m0 = spec.y[0];
    const keys = [...synth.entries()].map(([sv, key], i) => ({ key, label: sv, color: PALETTE[i % PALETTE.length], unit: m0.unit, format: m0.format }));
    return { xKey, data: order.map(x => byX.get(x)!), keys, tableRows: rows, tableColumns };
  }

  // One synthetic key per y measure.
  const keys = spec.y.map((y: ChartSeries, i) => ({ key: `k${i}`, label: y.label || y.field, color: PALETTE[i % PALETTE.length], unit: y.unit, format: y.format }));
  const data = rows.map(r => {
    const o: Record<string, unknown> = { [xKey]: r[xf] };
    spec.y!.forEach((y, i) => { o[`k${i}`] = num(r[y.field]); });
    return o;
  });
  return { xKey, data, keys, tableRows: rows, tableColumns };
}

// --- chart view ---

// Memoised: opening the export menu flips state on ChartCard, and without this
// that re-render restarts Recharts' enter animation. Mid-animation the pie's
// label layer is empty, so an export taken right after opening the menu loses
// the slice labels. `spec` is a prop and `model` is useMemo'd, so the chart only
// re-renders when the data actually changes.
const ChartView = memo(function ChartView({ spec, model }: { spec: ChartSpec; model: Model }) {
  const xf = model.xKey; // synthetic, dots-safe
  const stacked = spec.stacked ? 'stack' : undefined;

  // Value formatting from the series/axis hints (presentation only).
  const byKey: Record<string, SeriesKey> = {};
  model.keys.forEach(k => { byKey[k.key] = k; });
  const yFmt = (v: number) => formatValue(v, model.keys[0]?.unit, model.keys[0]?.format);
  const xFmt = (v: number) => formatValue(v, spec.x?.unit, spec.x?.format);
  // Recharts tooltip value formatter: format each value by its own series' hint
  // (the series name/label comes from the <Bar/Line/Area name> prop).
  const tip = (value: unknown, _name: unknown, item?: { dataKey?: unknown }): string => {
    const k = item?.dataKey != null ? byKey[String(item.dataKey)] : undefined;
    return formatValue(value, k?.unit, k?.format);
  };

  let chart: React.ReactElement | null = null;
  switch (spec.type) {
    case 'bar':
      chart = (
        <BarChart data={model.data}>
          {grid()}<XAxis dataKey={xf} {...axisProps} /><YAxis {...axisProps} tickFormatter={yFmt} /><Tooltip formatter={tip} /><Legend />
          {model.keys.map(k => <Bar key={k.key} dataKey={k.key} name={k.label} fill={k.color} stackId={stacked} />)}
        </BarChart>
      );
      break;
    case 'line':
      chart = (
        <LineChart data={model.data}>
          {grid()}<XAxis dataKey={xf} {...axisProps} /><YAxis {...axisProps} tickFormatter={yFmt} /><Tooltip formatter={tip} /><Legend />
          {model.keys.map(k => <Line key={k.key} type="monotone" dataKey={k.key} name={k.label} stroke={k.color} dot={false} />)}
        </LineChart>
      );
      break;
    case 'area':
      chart = (
        <AreaChart data={model.data}>
          {grid()}<XAxis dataKey={xf} {...axisProps} /><YAxis {...axisProps} tickFormatter={yFmt} /><Tooltip formatter={tip} /><Legend />
          {model.keys.map(k => <Area key={k.key} type="monotone" dataKey={k.key} name={k.label} stroke={k.color} fill={k.color} fillOpacity={0.25} stackId={stacked} />)}
        </AreaChart>
      );
      break;
    case 'scatter':
      // Normalize every series to shared {__x, __y} points so each <Scatter>
      // plots its OWN y field. Recharts derives y from the YAxis dataKey, so a
      // single shared YAxis dataKey would otherwise make extra series duplicate
      // the first.
      chart = (
        <ScatterChart>
          {grid()}<XAxis dataKey="__x" type="number" name={xf} {...axisProps} tickFormatter={xFmt} /><YAxis dataKey="__y" type="number" {...axisProps} tickFormatter={yFmt} /><Tooltip formatter={(v: unknown) => formatValue(v, model.keys[0]?.unit, model.keys[0]?.format)} /><Legend />
          {model.keys.map(k => (
            <Scatter
              key={k.key}
              name={k.label}
              fill={k.color}
              data={model.data.map(r => ({ __x: r[xf], __y: r[k.key] }))}
            />
          ))}
        </ScatterChart>
      );
      break;
    case 'pie': {
      const valueKey = model.keys[0]?.key;
      const pieFmt = (v: unknown) => formatValue(v, model.keys[0]?.unit, model.keys[0]?.format);
      chart = (
        <PieChart>
          <Tooltip formatter={pieFmt} /><Legend />
          <Pie data={model.data} dataKey={valueKey} nameKey={xf} outerRadius={100} label={(e: { value?: number }) => pieFmt(e.value)}>
            {model.data.map((_, i) => <Cell key={i} fill={PALETTE[i % PALETTE.length]} />)}
          </Pie>
        </PieChart>
      );
      break;
    }
  }

  if (!chart) return <DataTable rows={model.tableRows} columns={model.tableColumns} />;
  return (
    <div style={{ width: '100%', height: CHART_HEIGHT }}>
      <ResponsiveContainer width="100%" height="100%">{chart}</ResponsiveContainer>
    </div>
  );
});

// Concrete colors (not CSS vars) so a serialized/exported SVG is self-contained —
// var() doesn't resolve outside the dashboard's :root. These match the server
// SVG export palette.
const axisProps = { tick: { fontSize: 11, fill: '#616e7c' }, stroke: '#9aa5b1' } as const;
function grid() { return <CartesianGrid strokeDasharray="3 3" stroke="#e4e7eb" />; }

// --- kpi view ---

function KpiView({ spec }: { spec: ChartSpec }) {
  const k = spec.kpi!;
  const delta = typeof k.delta === 'number' ? k.delta : undefined;
  const deltaColor = delta === undefined ? undefined : delta < 0 ? 'var(--db-danger-text, #E45756)' : 'var(--db-success-text, #54A24B)';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', padding: '20px 0' }}>
      <div style={{ fontSize: 44, fontWeight: 700, color: 'var(--db-text-primary)' }}>
        {formatValue(k.value, k.unit, k.format)}
      </div>
      {delta !== undefined && (
        <div style={{ fontSize: 18, fontWeight: 600, color: deltaColor, marginTop: 4 }}>
          {delta >= 0 ? '+' : ''}{formatValue(delta, k.unit, k.format)}
        </div>
      )}
    </div>
  );
}

// --- table view / fallback ---

function DataTable({ rows, columns }: { rows: Record<string, unknown>[]; columns: string[] }) {
  if (!rows.length || !columns.length) return null;
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
        <thead>
          <tr>
            {columns.map(c => (
              <th key={c} style={{ textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--db-border-default)', color: 'var(--db-text-secondary)', fontWeight: 600 }}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map(c => (
                <td key={c} style={{ padding: '4px 8px', borderBottom: '1px solid var(--db-bg-muted)', color: 'var(--db-text-primary)' }}>{cellText(r[c])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- helpers ---

// --- export (WYSIWYG: serialize the on-screen Recharts svg, rasterize client-side) ---

const EXPORT_FONT = '-apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif';
const EXPORT_PAD = 16;
const TITLE_SIZE = 15;
const TITLE_LINE = 20;
const TITLE_GAP = 6; // between the last title line and the plot
const CAPTION_SIZE = 12;
const CAPTION_LINE = 15;
const CAPTION_GAP = 6;
const LEGEND_SIZE = 12;
const LEGEND_ROW = 18;
const LEGEND_GAP = 18; // trailing space after each entry
const LEGEND_LABEL_X = 15; // swatch width + gap before the label
const TEXT_TITLE = '#1f2933';
const TEXT_CAPTION = '#616e7c';

// serializeChartSvg composes a self-contained export image: the rendered plot
// nested inside an outer <svg> that also carries the card's title, legend and
// caption. None of that chrome lives inside the Recharts svg, and without it an
// export can be unreadable — a pie's categories exist ONLY in its legend.
// Returns null when there is no plot to export (table view, KPI, malformed).
export function serializeChartSvg(
  container: HTMLElement | null,
  meta?: { title?: string; caption?: string; alt?: string },
): string | null {
  // Recharts renders each legend swatch as its own `svg.recharts-surface`, so a
  // bare querySelector('svg') can return a 14x14 legend icon instead of the plot
  // (which one wins depends on render order). The plot is the direct child of
  // .recharts-wrapper; legend icons are nested under .recharts-legend-wrapper.
  const src = container?.querySelector('.recharts-wrapper > svg.recharts-surface');
  if (!src) return null;

  // jsdom and a detached node both report a zero-size rect; fall back to the
  // dashboard's own chart box so the export still has sane geometry.
  const rect = src.getBoundingClientRect();
  const pw = Math.max(1, Math.round(rect.width) || 820);
  const ph = Math.max(1, Math.round(rect.height) || CHART_HEIGHT);

  const title = meta?.title?.trim() || '';
  const caption = meta?.caption?.trim() || '';
  // Read the legend off the DOM rather than rebuilding it from the spec: that
  // keeps the export WYSIWYG and gets pie right for free (a pie's legend lists
  // the x categories, not the y measures, and its slice labels are values only).
  const legendRows = layoutLegend(readLegend(container), pw);

  const titleLines = title ? wrapText(title, pw, TITLE_SIZE) : [];
  const capLines = caption ? wrapText(caption, pw, CAPTION_SIZE) : [];
  const titleH = titleLines.length ? titleLines.length * TITLE_LINE + TITLE_GAP : 0;
  const legendH = legendRows.length ? legendRows.length * LEGEND_ROW + 4 : 0;
  const capH = capLines.length ? capLines.length * CAPTION_LINE + CAPTION_GAP : 0;

  const W = pw + EXPORT_PAD * 2;
  const H = EXPORT_PAD + titleH + ph + legendH + capH + EXPORT_PAD;

  const plot = src.cloneNode(true) as SVGSVGElement;
  // The on-screen svg is sized by CSS (width/height 100%); nested in the outer
  // svg that would resolve against the WRONG viewport, so pin explicit geometry.
  plot.removeAttribute('style');
  plot.removeAttribute('tabindex');
  plot.setAttribute('x', String(EXPORT_PAD));
  plot.setAttribute('y', String(EXPORT_PAD + titleH));
  plot.setAttribute('width', String(pw));
  plot.setAttribute('height', String(ph));
  if (!plot.getAttribute('viewBox')) plot.setAttribute('viewBox', `0 0 ${pw} ${ph}`);

  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${xmlEsc(EXPORT_FONT)}" role="img">`);
  // A standalone image needs its own accessible name; the card's aria-label is
  // on the <figure>, which is not part of the export. `alt` carries the same
  // fallback the figure uses, so a chart with neither title nor caption still
  // gets a name rather than a nameless role="img".
  const alt = meta?.alt?.trim() || caption || title;
  if (alt) out.push(`<title>${xmlEsc(alt)}</title>`);
  out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);

  let y = EXPORT_PAD;
  for (const line of titleLines) {
    y += TITLE_LINE;
    out.push(`<text x="${EXPORT_PAD}" y="${y - 5}" font-size="${TITLE_SIZE}" font-weight="600" fill="${TEXT_TITLE}">${xmlEsc(line)}</text>`);
  }

  out.push(new XMLSerializer().serializeToString(plot));
  y = EXPORT_PAD + titleH + ph + 14;

  for (const row of legendRows) {
    // Recharts centres the legend under the plot (text-align: center on its
    // default legend list), so centre each row here too. The trailing gap on the
    // last entry is not part of the visible row width.
    const rowW = row.reduce((sum, it) => sum + it.width, 0) - LEGEND_GAP;
    let x = EXPORT_PAD + Math.max(0, Math.round((pw - rowW) / 2));
    for (const item of row) {
      out.push(legendGlyph(item, x, y));
      out.push(`<text x="${x + LEGEND_LABEL_X}" y="${y + 1}" font-size="${LEGEND_SIZE}" fill="${xmlEsc(item.textColor)}">${xmlEsc(item.label)}</text>`);
      x += item.width;
    }
    y += LEGEND_ROW;
  }
  if (legendRows.length) y -= 4;

  for (const line of capLines) {
    out.push(`<text x="${EXPORT_PAD}" y="${y + 8}" font-size="${CAPTION_SIZE}" fill="${TEXT_CAPTION}">${xmlEsc(line)}</text>`);
    y += CAPTION_LINE;
  }
  out.push('</svg>');
  return out.join('');
}

interface LegendItem { label: string; color: string; textColor: string; shape: 'rect' | 'line'; width: number }

// readLegend pulls the rendered legend entries (label + swatch) out of the
// Recharts legend DOM. Returns [] when the chart has no legend.
//
// The icon is filled for bar/area/pie (`fill="#4C78A8" stroke="none"`) but
// STROKED for line/scatter (`fill="none" stroke="#4C78A8"`), so reading `fill`
// alone yields "none" and draws an invisible swatch on line charts.
function readLegend(container: HTMLElement | null): LegendItem[] {
  const nodes = container?.querySelectorAll('.recharts-legend-item') ?? [];
  const items: LegendItem[] = [];
  nodes.forEach(li => {
    const label = (li.textContent || '').trim();
    if (!label) return;
    const swatch = li.querySelector('.recharts-legend-icon, path, rect, line');
    const fill = usableColor(swatch?.getAttribute('fill'));
    const stroke = usableColor(swatch?.getAttribute('stroke'));
    const shape: 'rect' | 'line' = fill ? 'rect' : 'line';
    const color = fill || stroke || '#8c9aa8';
    // Recharts tints the label with the series colour; take the rendered value
    // so the export matches the card instead of inventing a grey.
    const textEl = li.querySelector<HTMLElement>('.recharts-legend-item-text');
    items.push({
      label,
      color,
      textColor: textEl?.style.color || color,
      shape,
      width: 15 + measureText(label, 12) + LEGEND_GAP,
    });
  });
  return items;
}

function usableColor(v: string | null | undefined): string | null {
  return v && v !== 'none' && v !== 'transparent' ? v : null;
}

// legendGlyph mirrors the on-screen icon: a filled chip for bar/area/pie, a
// line-with-dot for line/scatter.
function legendGlyph(item: LegendItem, x: number, y: number): string {
  const c = xmlEsc(item.color);
  if (item.shape === 'line') {
    return `<line x1="${x}" y1="${y - 3}" x2="${x + 11}" y2="${y - 3}" stroke="${c}" stroke-width="2"/>`
      + `<circle cx="${x + 5.5}" cy="${y - 3}" r="3" fill="${c}"/>`;
  }
  return `<rect x="${x}" y="${y - 8}" width="10" height="10" rx="2" fill="${c}"/>`;
}

// layoutLegend packs items into rows that fit the plot width.
function layoutLegend(items: LegendItem[], maxW: number): LegendItem[][] {
  const rows: LegendItem[][] = [];
  let row: LegendItem[] = [];
  let w = 0;
  for (const item of items) {
    if (row.length && w + item.width > maxW) { rows.push(row); row = []; w = 0; }
    row.push(item);
    w += item.width;
  }
  if (row.length) rows.push(row);
  return rows;
}

// wrapText greedily wraps to maxW. SVG has no auto-wrap, so the caption has to
// be split into discrete lines at serialize time.
function wrapText(text: string, maxW: number, fontSize: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && measureText(next, fontSize) > maxW) { lines.push(line); line = word; }
    else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

// measureText uses a canvas when one is available and falls back to an average
// glyph-width estimate (jsdom has no 2d context, and export is best-effort).
function measureText(text: string, fontSize: number): number {
  if (measureCtx === undefined) {
    try { measureCtx = document.createElement('canvas').getContext('2d'); }
    catch { measureCtx = null; }
  }
  if (measureCtx) {
    measureCtx.font = `${fontSize}px ${EXPORT_FONT}`;
    return measureCtx.measureText(text).width;
  }
  return text.length * fontSize * 0.55;
}

// xmlEsc escapes for both text nodes and attribute values — colours and labels
// come from the DOM, and the export is written as a string rather than built as
// nodes, so nothing else sanitises them.
function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// svgToPngBlob rasterizes an SVG string to a PNG blob via an offscreen canvas
// (2× for crispness). No server round-trip and no server-side font/raster lib.
function svgToPngBlob(svgStr: string, scale = 2): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || 820;
        const h = img.naturalHeight || 300;
        const canvas = document.createElement('canvas');
        canvas.width = w * scale;
        canvas.height = h * scale;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('no 2d context')); return; }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png');
      } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('svg image load failed')); };
    img.src = url;
  });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileBase(name: string): string {
  const s = name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return s || 'chart';
}

function unionColumns(rows: Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); out.push(k); }
  return out;
}

function kpiRows(spec: ChartSpec): Record<string, unknown>[] {
  const k = spec.kpi!;
  const row: Record<string, unknown> = { [k.value_field]: k.value };
  if (k.delta_field && typeof k.delta === 'number') row[k.delta_field] = k.delta;
  return [row];
}
function kpiColumns(spec: ChartSpec): string[] {
  const k = spec.kpi!;
  return k.delta_field && typeof k.delta === 'number' ? [k.value_field, k.delta_field] : [k.value_field];
}

// cellText renders a table cell VERBATIM — the table fallback is the exact,
// grounded data, so numbers are shown at full precision (unlike the chart's
// formatValue, which compacts + applies unit/format hints for display).
function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v);
}
