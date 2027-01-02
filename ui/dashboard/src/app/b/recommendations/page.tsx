'use client';

// What to do next (#519): the project's recommendations, highest priority
// first, each drawn from the insights it came from.

import { Suspense } from 'react';
import FindingsList from '@/components/business/findings/FindingsList';
import { LoadingBlocks } from '@/components/business/kit';

export default function BusinessRecommendationsPage() {
  return (
    <Suspense fallback={<LoadingBlocks rows={3} height={120} />}>
      <FindingsList kind="recommendation" />
    </Suspense>
  );
}
