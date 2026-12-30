'use client';

// One insight (#519), addressed by its own id — the way the mobile client
// addresses it, and the way a tile, a search hit or a citation names it. The
// full view's /discoveries/{runId}/insights/{id} shape needs a run a business
// reader never had in hand.

import { Suspense } from 'react';
import { useParams } from 'next/navigation';
import FindingDetail from '@/components/business/findings/FindingDetail';
import { LoadingBlocks } from '@/components/business/kit';

export default function BusinessInsightPage() {
  // The list this was opened from travels in the query string — the filter it
  // was showing — and useSearchParams suspends while that resolves.
  return (
    <Suspense fallback={<LoadingBlocks rows={3} height={110} />}>
      <Body />
    </Suspense>
  );
}

function Body() {
  const { insightId } = useParams<{ insightId: string }>();
  return <FindingDetail kind="insight" findingId={insightId} />;
}
