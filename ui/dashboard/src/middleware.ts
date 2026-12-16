import { NextRequest, NextResponse } from 'next/server';
import { proxyApiRequest } from '@/lib/apiProxy';

// Force Node.js runtime so the undici Agent in lib/apiProxy.ts is usable.
// Edge runtime uses a different fetch implementation that doesn't honour the
// dispatcher option.
export const runtime = 'nodejs';

export async function middleware(request: NextRequest) {
  // Only proxy /api/* requests (not /health or other dashboard routes)
  if (!request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.next();
  }
  return proxyApiRequest(request);
}

export const config = {
  // Only run middleware on /api/* paths
  matcher: '/api/:path*',
};
