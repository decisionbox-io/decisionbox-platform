'use client';

// Where a business-mode reader lands when they follow a link to a page the
// business view does not serve (#519) — from a colleague, an email, an old
// bookmark. Never a 404 and never a dead end.
//
// The path arrives as `?from=`, which is read through Suspense: useSearchParams
// suspends while the query string resolves, and the boundary keeps that from
// pushing the whole route into a client-side bail-out at build time.

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import FullViewOnly from '@/components/business/FullViewOnly';

function NeedsFullViewBody() {
  const params = useSearchParams();
  return <FullViewOnly path={params.get('from')} />;
}

export default function NeedsFullViewPage() {
  return (
    <div style={{ padding: '36px 0' }}>
      <Suspense fallback={<FullViewOnly />}>
        <NeedsFullViewBody />
      </Suspense>
    </div>
  );
}
