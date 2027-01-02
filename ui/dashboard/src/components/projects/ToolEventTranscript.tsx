// ToolEventTranscript renders the agentic data-query transcript: one card
// per tool event (a SQL query with a bounded result preview, a schema
// lookup, or a table search). It is summary-only by construction — the
// API never sends raw result sets, only the QuerySummary preview — so the
// dashboard cannot leak a full table.
//
// Used both live (events stream in via the cursor poll) and on history
// reload (persisted tool_events). Styling uses tokens.css variables only,
// matching the Ask page.
'use client';

import { IconDatabase, IconTable, IconSearch, IconAlertTriangle, IconCheck, IconBulb, IconChartBar, IconFileText, IconPhoto } from '@tabler/icons-react';
import type { ToolEvent, QuerySummary, ChartSpec } from '@/lib/ask-api';
import { toolEventTitle, insightTypeLabel, humanizeEnum } from '@/lib/labels';

export default function ToolEventTranscript({ events }: { events: ToolEvent[] }) {
  if (!events || events.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
      {events.map((ev, i) => (
        <EventCard key={`${ev.round}-${ev.name}-${i}`} event={ev} />
      ))}
    </div>
  );
}

function EventCard({ event }: { event: ToolEvent }) {
  switch (event.name) {
    case 'query_data':
      return <QueryCard event={event} />;
    case 'lookup_schema':
      return <LookupCard event={event} />;
    case 'search_tables':
      return <SearchCard event={event} />;
    case 'search_insights':
      return <SearchInsightsCard event={event} />;
    case 'render_chart':
      return <ChartEventCard event={event} />;
    case 'run_python':
      return <FileCodeCard event={event} />;
    case 'view_image':
      return <ViewImageCard event={event} />;
    default:
      return <GenericCard event={event} />;
  }
}

const cardStyle: React.CSSProperties = {
  border: '1px solid var(--db-border-default)',
  borderRadius: 'var(--db-radius-md, 8px)',
  background: 'var(--db-bg-muted)',
  padding: '8px 10px',
  fontSize: 12,
};

const headerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  color: 'var(--db-text-secondary)',
  fontWeight: 600,
};

function QueryCard({ event }: { event: ToolEvent }) {
  const purpose = (event.args?.purpose as string) || '';
  const summary = (event.output as QuerySummary | undefined) || undefined;
  // Prefer the query that actually ran (summary.sql) — when the executor
  // auto-repairs one it differs from the model's original args.sql, and
  // showing the original would misrepresent what produced the preview.
  // The wire field is named `sql` for every source; the value is whatever
  // that datasource accepts.
  const query = summary?.sql || (event.args?.sql as string) || '';

  return (
    <div style={cardStyle}>
      <div style={headerStyle}>
        <IconDatabase size={14} color="var(--db-blue-text)" />
        <span>Ran query{event.round ? ` · step ${event.round}` : ''}</span>
        {summary?.fixed && (
          <span title="Query was auto-repaired" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, color: 'var(--db-amber-text)' }}>
            <IconCheck size={12} /> auto-repaired
          </span>
        )}
        {typeof event.latency_ms === 'number' && event.latency_ms > 0 && (
          <span style={{ marginLeft: 'auto', color: 'var(--db-text-tertiary)' }}>{formatMs(event.latency_ms)}</span>
        )}
      </div>

      {purpose && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4, color: 'var(--db-text-tertiary)', marginTop: 2, fontStyle: 'italic' }}>
          <IconBulb size={12} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{purpose}</span>
        </div>
      )}

      {query && (
        <details style={{ marginTop: 6 }}>
          {/* "Query", not "SQL": this block holds whatever the targeted
              datasource accepts, and a cube's queries are report requests
              rather than statements. The label named a language the content
              often is not — the content itself is one expand away. */}
          <summary style={{ cursor: 'pointer', color: 'var(--db-text-link)' }}>Query</summary>
          <pre style={{
            margin: '6px 0 0', padding: 8, background: 'var(--db-bg-white)',
            border: '1px solid var(--db-border-default)', borderRadius: 6,
            overflowX: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>{query}</pre>
        </details>
      )}

      {event.error ? (
        <div style={{ marginTop: 6, color: 'var(--db-red-text, #c0392b)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <IconAlertTriangle size={13} /> {event.error}
        </div>
      ) : summary ? (
        <ResultPreview summary={summary} />
      ) : null}
    </div>
  );
}

function ResultPreview({ summary }: { summary: QuerySummary }) {
  const cols = summary.columns || [];
  const rows = summary.preview || [];
  const rowLabel = `${summary.row_count.toLocaleString()} row${summary.row_count !== 1 ? 's' : ''}`;
  // Collapsed by default (like the SQL block) so the result table doesn't
  // dominate the panel; the row count stays visible in the summary.
  return (
    <details style={{ marginTop: 6 }}>
      <summary style={{ cursor: 'pointer', color: 'var(--db-text-link)' }}>
        Results · {rowLabel}{summary.note ? ` — ${summary.note}` : ''}
      </summary>
      {cols.length > 0 && rows.length > 0 && (
        <div style={{ overflowX: 'auto', marginTop: 6 }}>
          <table style={{ borderCollapse: 'collapse', fontSize: 11, width: '100%' }}>
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c} style={{ borderBottom: '2px solid var(--db-border-default)', padding: '3px 8px', textAlign: 'left', fontWeight: 600 }}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {cols.map((c) => (
                    <td key={c} style={{ borderBottom: '1px solid var(--db-border-default)', padding: '3px 8px', whiteSpace: 'nowrap' }}>
                      {renderCell(row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </details>
  );
}

function LookupCard({ event }: { event: ToolEvent }) {
  const out = (event.output as { tables?: { table: string }[]; not_found?: string[] } | undefined) || {};
  const tables = (out.tables || []).map((t) => t.table);
  return (
    <div style={cardStyle}>
      <div style={headerStyle}>
        <IconTable size={14} color="var(--db-purple-text)" />
        <span>Inspected schema</span>
      </div>
      {tables.length > 0 && <div style={{ color: 'var(--db-text-secondary)', marginTop: 2 }}>{tables.join(', ')}</div>}
      {out.not_found && out.not_found.length > 0 && (
        <div style={{ color: 'var(--db-text-tertiary)', marginTop: 2 }}>Not found: {out.not_found.join(', ')}</div>
      )}
      {event.error && <div style={{ marginTop: 4, color: 'var(--db-text-tertiary)' }}>{event.error}</div>}
    </div>
  );
}

function SearchCard({ event }: { event: ToolEvent }) {
  const query = (event.args?.query as string) || '';
  const hits = (event.output as { table?: string; blurb?: string }[] | undefined) || [];
  return (
    <div style={cardStyle}>
      <div style={headerStyle}>
        <IconSearch size={14} color="var(--db-text-secondary)" />
        <span>Searched tables{query ? `: “${query}”` : ''}</span>
      </div>
      {Array.isArray(hits) && hits.length > 0 && (
        <ul style={{ margin: '4px 0 0', paddingLeft: 18, color: 'var(--db-text-secondary)' }}>
          {hits.slice(0, 8).map((h, i) => (
            <li key={i}>{h.table}</li>
          ))}
        </ul>
      )}
      {event.error && <div style={{ marginTop: 4, color: 'var(--db-text-tertiary)' }}>{event.error}</div>}
    </div>
  );
}

// InsightHitView is the search_insights tool-event output projection (the agent
// emits id/type/name/description/severity/analysis_area/score per hit).
interface InsightHitView {
  id?: string;
  type?: string;
  name?: string;
  description?: string;
  severity?: string;
  analysis_area?: string;
}

// extractInsightHits tolerates both search_insights output shapes: the
// ask-serve data-query path emits a bare array (insightsSummary), while the
// in-API RAG loop emits `{ hits: [...] }` (runSearchInsights). Either yields the
// hit list; anything else yields [].
function extractInsightHits(output: unknown): InsightHitView[] {
  if (Array.isArray(output)) return output as InsightHitView[];
  if (output && typeof output === 'object' && Array.isArray((output as { hits?: unknown }).hits)) {
    return (output as { hits: InsightHitView[] }).hits;
  }
  return [];
}

function SearchInsightsCard({ event }: { event: ToolEvent }) {
  const query = (event.args?.query as string) || '';
  const hits = extractInsightHits(event.output);
  const hasHits = hits.length > 0;
  return (
    <div style={cardStyle}>
      <div style={headerStyle}>
        <IconBulb size={14} color="var(--db-amber-text)" />
        <span>Reviewed insights &amp; recommendations{query ? `: “${query}”` : ''}</span>
      </div>
      {hasHits ? (
        <ul style={{ margin: '6px 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {hits.slice(0, 8).map((h, i) => (
            <li key={h.id || i}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 10, fontWeight: 600, textTransform: 'uppercase', letterSpacing: 0.3, color: 'var(--db-text-tertiary)' }}>
                  {insightTypeLabel(h.type)}
                </span>
                <span style={{ color: 'var(--db-text-secondary)', fontWeight: 600 }}>{h.name || '—'}</span>
                {h.severity && (
                  <span style={{ fontSize: 10, fontWeight: 500, padding: '0 6px', borderRadius: 'var(--db-radius)', background: 'var(--db-bg-white)', border: '1px solid var(--db-border-default)', color: 'var(--db-text-secondary)' }}>
                    {humanizeEnum(h.severity)}
                  </span>
                )}
                {h.analysis_area && (
                  <span style={{ color: 'var(--db-text-tertiary)', fontSize: 11 }}>{humanizeEnum(h.analysis_area)}</span>
                )}
              </div>
              {h.description && (
                <div style={{ color: 'var(--db-text-tertiary)', marginTop: 1, fontSize: 11 }}>{truncate(h.description, 140)}</div>
              )}
            </li>
          ))}
        </ul>
      ) : !event.error ? (
        <div style={{ color: 'var(--db-text-tertiary)', marginTop: 2 }}>No matching insights found.</div>
      ) : null}
      {event.error && <div style={{ marginTop: 4, color: 'var(--db-text-tertiary)' }}>{event.error}</div>}
    </div>
  );
}

// ChartEventCard is a compact steps-panel row for a render_chart event — the
// chart itself renders inline with the answer (see the Ask page). It shows the
// chart type and the query step it was grounded on, or the rejection reason.
function ChartEventCard({ event }: { event: ToolEvent }) {
  const spec = (event.output as ChartSpec | undefined) || undefined;
  // No 'chart' fallback here — the word is appended below, and a rejected spec
  // often carries no type at all (output is set only on success, and a spec
  // malformed enough to be rejected may have omitted `type`), which rendered as
  // "Generated chart chart".
  const type = spec?.type || (event.args?.type as string) || '';
  const kind = type ? `${type} chart` : 'chart';
  const source = spec?.source_step_id || (event.args?.source_step_id as string) || '';
  return (
    <div style={cardStyle}>
      <div style={headerStyle}>
        <IconChartBar size={13} />
        {/* "Generated" would claim success for a chart the validator refused. */}
        <span>{event.error ? `Rejected ${kind}` : `Generated ${kind}`}{source ? ` · source ${source}` : ''}</span>
      </div>
      {event.error && (
        <div style={{ marginTop: 4, color: 'var(--db-red-text, #c0392b)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <IconAlertTriangle size={13} /> {event.error}
        </div>
      )}
    </div>
  );
}

// FileCodeCard is one run of the model's own code over the files attached to
// the conversation: what it ran and what it saw. This is how a reader checks
// an answer that came from a file — the figures are in the output.
function FileCodeCard({ event }: { event: ToolEvent }) {
  const purpose = (event.args?.purpose as string) || '';
  const code = (event.args?.code as string) || '';
  const output = typeof event.output === 'string' ? event.output : '';
  return (
    <div style={cardStyle} data-testid="step-run-python">
      <div style={headerStyle}>
        <IconFileText size={14} color="var(--db-blue-text)" />
        <span>{toolEventTitle(event.name)}{event.round ? ` · step ${event.round}` : ''}</span>
        {typeof event.latency_ms === 'number' && event.latency_ms > 0 && (
          <span style={{ marginLeft: 'auto', color: 'var(--db-text-tertiary)' }}>{formatMs(event.latency_ms)}</span>
        )}
      </div>
      {purpose && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4, color: 'var(--db-text-tertiary)', marginTop: 2, fontStyle: 'italic' }}>
          <IconBulb size={12} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{purpose}</span>
        </div>
      )}
      {code && (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', color: 'var(--db-text-link)' }}>Code</summary>
          <pre style={preStyle}>{code}</pre>
        </details>
      )}
      {event.error ? (
        <div style={{ marginTop: 6, color: 'var(--db-red-text, #c0392b)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <IconAlertTriangle size={13} /> {event.error}
        </div>
      ) : output ? (
        <details style={{ marginTop: 6 }}>
          <summary style={{ cursor: 'pointer', color: 'var(--db-text-link)' }}>Output</summary>
          <pre style={preStyle}>{output}</pre>
        </details>
      ) : null}
    </div>
  );
}

// ViewImageCard is the model looking at a picture: an attached image, or a
// page it rendered. The picture itself is not kept; the card says which one.
function ViewImageCard({ event }: { event: ToolEvent }) {
  const purpose = (event.args?.purpose as string) || '';
  const path = (event.args?.path as string) || '';
  return (
    <div style={cardStyle} data-testid="step-view-image">
      <div style={headerStyle}>
        <IconPhoto size={14} color="var(--db-blue-text)" />
        <span>{toolEventTitle(event.name)}{event.round ? ` · step ${event.round}` : ''}</span>
      </div>
      {path && <div style={{ marginTop: 2, color: 'var(--db-text-secondary)' }}>{path.replace(/^\/?work\//, '').replace(/^in\//, '')}</div>}
      {purpose && (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 4, color: 'var(--db-text-tertiary)', marginTop: 2, fontStyle: 'italic' }}>
          <IconBulb size={12} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{purpose}</span>
        </div>
      )}
      {event.error && (
        <div style={{ marginTop: 6, color: 'var(--db-red-text, #c0392b)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <IconAlertTriangle size={13} /> {event.error}
        </div>
      )}
    </div>
  );
}

const preStyle: React.CSSProperties = {
  margin: '6px 0 0', padding: 8, background: 'var(--db-bg-white)',
  border: '1px solid var(--db-border-default)', borderRadius: 6,
  overflowX: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  maxHeight: 320, overflowY: 'auto',
};

function GenericCard({ event }: { event: ToolEvent }) {
  return (
    <div style={cardStyle}>
      <div style={headerStyle}><span>{toolEventTitle(event.name)}</span></div>
      {event.error && (
        <div style={{ marginTop: 4, color: 'var(--db-red-text, #c0392b)', display: 'flex', alignItems: 'center', gap: 4 }}>
          <IconAlertTriangle size={13} /> {event.error}
        </div>
      )}
    </div>
  );
}

function renderCell(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  return s.length > 60 ? s.slice(0, 60) + '…' : s;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
