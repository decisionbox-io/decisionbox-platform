'use client';

// How the insights in hand divide up by severity (#519), in words: "High 25 ·
// Medium 2" (the business UI redesign, Can 21 Dec 2026: labels are plain
// text, no colour). Each count is a door into exactly the severity it
// counts. A severity with nothing in it is not listed, and a count never
// opens a GROUP of severities — a link that groups cannot lead anywhere true.

import Link from 'next/link';
import { TRIAGE_SEVERITIES, type BusinessFinding, type Severity } from '@/lib/business/finding';
import { severityStyle } from '@/components/business/findings/severity';
import { businessRoutes } from '@/lib/business/routes';
import { count } from '@/lib/business/format';

export function severityCounts(findings: BusinessFinding[]): Record<Severity, number> {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, other: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

/**
 * [onSelect] makes the bands FILTER rather than navigate, which is what a list
 * that already shows these findings wants — the home, which is somewhere else,
 * leaves it out and each band is a link into the list instead. Same two
 * behaviours the mobile app gives it.
 */
export default function SeverityBreakdown({
  findings,
  selected,
  onSelect,
}: {
  findings: BusinessFinding[];
  selected?: Severity | null;
  onSelect?: (severity: Severity) => void;
}) {
  const counts = severityCounts(findings);
  const bands = TRIAGE_SEVERITIES.map((severity) => ({
    severity,
    value: counts[severity],
    style: severityStyle(severity),
  })).filter((band) => band.value > 0);
  const total = bands.reduce((sum, band) => sum + band.value, 0);
  if (total === 0) return null;

  return (
    <span data-testid="b-severity-breakdown" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline' }}>
      {bands.map((band, index) => {
        const label = `${band.style.label} ${count(band.value)}`;
        const style = {
          fontSize: 'inherit',
          fontFamily: 'inherit',
          border: 'none',
          background: 'transparent',
          padding: 0,
          cursor: 'pointer',
          fontWeight: selected === band.severity ? 700 : 'inherit',
          color: 'inherit',
          textDecoration: 'none',
        } as const;
        return (
          <span key={band.severity} style={{ whiteSpace: 'nowrap' }}>
            {index > 0 && <span aria-hidden style={{ padding: '0 8px' }}>·</span>}
            {onSelect ? (
              <button
                type="button"
                className="dbx-b-quiet"
                onClick={() => onSelect(band.severity)}
                data-testid={`b-severity-legend-${band.severity}`}
                aria-pressed={selected === band.severity}
                style={style}
              >
                {label}
              </button>
            ) : (
              <Link
                href={businessRoutes.insightsBySeverity(band.severity)}
                className="dbx-b-quiet"
                data-testid={`b-severity-legend-${band.severity}`}
                style={style}
              >
                {label}
              </Link>
            )}
          </span>
        );
      })}
    </span>
  );
}
