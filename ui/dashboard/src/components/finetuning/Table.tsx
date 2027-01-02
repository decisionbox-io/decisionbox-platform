'use client';

import { ReactNode, CSSProperties } from 'react';

// FineTuningTable + Tr + Td mirror the design language used by the
// rest of the dashboard's list pages (see
// src/components/common/UIComponents.tsx `Th` + the discovery-run
// insights table at src/app/projects/[id]/discoveries/[runId]/page.tsx).
//
// Three pieces:
//
//   <FineTuningTable headers={<><Th .../><Th .../></>}>
//     <Tr>
//       <Td>...</Td>
//       <Td numeric>123</Td>
//     </Tr>
//   </FineTuningTable>
//
// FineTuningTable owns the outer card wrapper (background + border
// + radius + overflow) and the bare `<table>` element with
// borderCollapse + the dashboard's 13px row font size. Tr owns
// hover-row state. Td handles standard padding plus the numeric
// variant (right-align + tabular-nums) the rest of the dashboard
// uses for counts.

export function FineTuningTable({
  headers,
  children,
  testId,
}: {
  headers: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div
      style={{
        background: 'var(--db-bg-white)',
        border: '1px solid var(--db-border-default)',
        borderRadius: 'var(--db-radius-lg)',
        // overflow-x: auto so any cell that resists wrapping
        // (long unbroken provider IDs, monospace SQL with no
        // spaces) scrolls inside the card instead of pushing the
        // surrounding page beyond the viewport. overflow-y: hidden
        // keeps the rounded-corner clip on the top + bottom edges.
        overflowX: 'auto',
        overflowY: 'hidden',
        marginBottom: 24,
        // minWidth: 0 in flex/grid parents lets the card shrink
        // below its content size; without it the auto overflow
        // never kicks in because the card still grows.
        minWidth: 0,
        maxWidth: '100%',
      }}
      data-testid={testId}
    >
      <table style={{
        width: '100%',
        borderCollapse: 'collapse',
        fontSize: 13,
        // table-layout: fixed forces columns to honour their
        // declared widths (from <Th width="…" />) instead of
        // auto-sizing on content. Combined with word-break on
        // <Td>, long content wraps inside the cell.
        tableLayout: 'fixed',
      }}>
        <thead>
          <tr>{headers}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Tr({ children }: { children: ReactNode }) {
  return (
    <tr
      style={{ borderBottom: '1px solid var(--db-border-default)' }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = 'var(--db-bg-muted)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'transparent';
      }}
    >
      {children}
    </tr>
  );
}

export function Td({
  children,
  numeric,
  nowrap,
  width,
}: {
  children: ReactNode;
  numeric?: boolean;
  nowrap?: boolean;
  width?: string | number;
}) {
  const style: CSSProperties = {
    padding: '10px 12px',
    verticalAlign: 'top',
    width,
    // word-break on the default cell so long unbroken strings
    // (Vertex resource IDs, SQL fragments) wrap inside the cell
    // rather than pushing the table-layout: fixed column wider
    // than its declared width.
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
  };
  if (numeric) {
    style.textAlign = 'right';
    style.fontVariantNumeric = 'tabular-nums';
    style.whiteSpace = 'nowrap';
    style.wordBreak = 'normal';
    style.overflowWrap = 'normal';
  } else if (nowrap) {
    style.whiteSpace = 'nowrap';
    style.wordBreak = 'normal';
    style.overflowWrap = 'normal';
  }
  return <td style={style}>{children}</td>;
}
