'use client';

// The old address of the project overview. Home is one page now (#579): the
// bot feed first, then the overview, at /b. A saved link lands there, with
// whatever it carried.

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { businessRoutes } from '@/lib/business/routes';

export default function OldHomeAddress() {
  const router = useRouter();
  useEffect(() => {
    router.replace(`${businessRoutes.home}${window.location.search}`);
  }, [router]);
  return null;
}
