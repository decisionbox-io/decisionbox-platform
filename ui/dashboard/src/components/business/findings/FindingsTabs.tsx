'use client';

// Findings: one page, four tabs (Can, 21 Dec 2026) — Insights,
// Recommendations, Executive summary and Reports. Each tab keeps its own
// address, so every existing link and the Back button still land where they
// did; this is the header they share.
//
// The executive summary and reports keep their gating: the summary needs the
// deployment's entitlement and the reader's permission, reports need both
// report generation and data queries (a report carries data-query rows).

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';
import { PageHeader, Tabs } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';

/** The addresses that are Findings, tabs and the findings under them. */
export const FINDINGS_PATHS = [
  businessRoutes.insights,
  businessRoutes.recommendations,
  businessRoutes.summaries,
  businessRoutes.reports,
];

export interface FindingsTab {
  key: 'insights' | 'recommendations' | 'summaries' | 'reports';
  label: string;
  href: string;
}

/** The tabs this reader has, in order. */
export function useFindingsTabs(): FindingsTab[] {
  const { enabled: summariesEnabled } = useFeatureEnabled('executive-summary');
  const { can } = usePermissions();
  const tabs: FindingsTab[] = [
    { key: 'insights', label: 'Insights', href: businessRoutes.insights },
    { key: 'recommendations', label: 'Recommendations', href: businessRoutes.recommendations },
  ];
  if (summariesEnabled && can('execsummary.view', 'viewer')) {
    tabs.push({ key: 'summaries', label: 'Executive summary', href: businessRoutes.summaries });
  }
  if (can('reports.generate', 'viewer') && can('ask.data_query', 'viewer')) {
    tabs.push({ key: 'reports', label: 'Reports', href: businessRoutes.reports });
  }
  return tabs;
}

/**
 * "Findings", an optional line on the right (when it was updated), and the
 * tabs. [children] sits between the title and the tabs — the project
 * overview, on the lists.
 */
export default function FindingsTabs({ right, children }: { right?: ReactNode; children?: ReactNode }) {
  const pathname = usePathname() ?? '';
  const tabs = useFindingsTabs();
  const active = tabs.find((t) => pathname === t.href || pathname.startsWith(`${t.href}/`))?.key;
  return (
    <div data-testid="b-findings-tabs">
      <PageHeader title="Findings" right={right} />
      {children}
      <Tabs
        label="Findings"
        items={tabs.map((t) => ({ key: t.key, label: t.label, href: t.href, testId: `b-tab-${t.key}` }))}
        active={active}
      />
    </div>
  );
}

