'use client';

// The insights the active project found (#519), filterable by severity, by
// analysis area, or by whether the claims checked out — the three entry points
// the home's tiles and search's area cards lead to.

import { Suspense } from 'react';
import FindingsList from '@/components/business/findings/FindingsList';
import { LoadingBlocks } from '@/components/business/kit';

export default function BusinessInsightsPage() {
  // The filters arrive in the query string, and useSearchParams suspends while
  // it resolves.
  return (
    <Suspense fallback={<LoadingBlocks rows={3} height={120} />}>
      <FindingsList kind="insight" />
    </Suspense>
  );
}
