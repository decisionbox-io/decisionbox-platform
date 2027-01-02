'use client';

// Search is inside the Insights page now (#579). An address to the old Search
// page, from a bookmark or a colleague's message, opens Insights with the same
// search filled in, for the same project.

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { LoadingBlocks } from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';

export default function SearchMovedPage() {
  return (
    <Suspense fallback={<LoadingBlocks rows={1} />}>
      <Forward />
    </Suspense>
  );
}

function Forward() {
  const router = useRouter();
  const params = useSearchParams();
  useEffect(() => {
    const q = params?.get('q');
    const p = params?.get('p') ?? undefined;
    router.replace(q ? businessRoutes.searchFor(q, p) : businessRoutes.insights);
  }, [params, router]);
  return <LoadingBlocks rows={1} />;
}
