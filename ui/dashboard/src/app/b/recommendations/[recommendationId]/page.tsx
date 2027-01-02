'use client';

// One recommendation (#519): what it would change, what it means, what to do,
// and the insights it came from.

import { Suspense } from 'react';
import { useParams } from 'next/navigation';
import FindingDetail from '@/components/business/findings/FindingDetail';
import { LoadingBlocks } from '@/components/business/kit';

export default function BusinessRecommendationPage() {
  // The list this was opened from travels in the query string — the filter it
  // was showing — and useSearchParams suspends while that resolves.
  return (
    <Suspense fallback={<LoadingBlocks rows={3} height={110} />}>
      <Body />
    </Suspense>
  );
}

function Body() {
  const { recommendationId } = useParams<{ recommendationId: string }>();
  return <FindingDetail kind="recommendation" findingId={recommendationId} />;
}
