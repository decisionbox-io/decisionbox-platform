// POST /view-mode — turns the business view (#519) on or off.
//
// NOT under /api/: the dashboard middleware proxies every /api/* request to the
// backend API (everything except /api/auth/*, /login and /health), so a route
// handler there would never be reached.
//
// A plain form POST rather than a fetch: it works without JavaScript, it is a
// full document request either way — which is what makes the switch flash-free,
// since the next render already has the new cookie — and it is one line to
// drive from a test.

import { NextRequest, NextResponse } from 'next/server';
import {
  BUSINESS_MODE,
  FULL_MODE,
  VIEW_MODE_COOKIE,
  VIEW_MODE_MAX_AGE_SECONDS,
  isSecureRequest,
  viewModeCookieOptions,
} from '@/lib/business/view-mode';
import {
  BUSINESS_PROJECT_COOKIE,
  BUSINESS_PROJECT_MAX_AGE_SECONDS,
  isProjectId,
} from '@/lib/business/project-store';
import { BUSINESS_ROOT, safeInternalPath } from '@/lib/business/routes';

/** Where each mode lands when the form names no destination, or an unsafe one. */
const DEFAULT_DESTINATION = { business: BUSINESS_ROOT, full: '/' } as const;

export async function POST(request: NextRequest): Promise<NextResponse> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    form = new FormData();
  }

  const business = form.get('mode') === BUSINESS_MODE;
  const requested = form.get('to');
  const to =
    (typeof requested === 'string' ? safeInternalPath(requested) : null) ??
    DEFAULT_DESTINATION[business ? 'business' : 'full'];

  // 303, because the switch is a POST and the browser must follow it with a
  // GET — and a RELATIVE Location, which the browser resolves against the
  // address it actually asked for. `NextResponse.redirect` needs an absolute
  // URL and would take its origin from `request.url`, which is the origin the
  // server sees: behind a proxy, or a server bound to 0.0.0.0, that is an
  // internal address and the reader is sent somewhere they cannot reach.
  // Verified in a browser, where it sent the switch to http://0.0.0.0:3520/.
  const response = new NextResponse(null, { status: 303, headers: { Location: to } });
  const secure = isSecureRequest(request.headers, request.url);
  const options = viewModeCookieOptions(secure);

  if (business) {
    response.cookies.set({
      name: VIEW_MODE_COOKIE,
      value: BUSINESS_MODE,
      maxAge: VIEW_MODE_MAX_AGE_SECONDS,
      ...options,
    });
  } else {
    // WRITTEN, not expired. It reads the same as no cookie — the full
    // dashboard — but it records that the reader was asked and answered, so
    // the chooser does not ask again tomorrow. Set rather than deleted for
    // the original reason too: the header has to overwrite whatever the
    // browser already holds for this path.
    response.cookies.set({
      name: VIEW_MODE_COOKIE,
      value: FULL_MODE,
      maxAge: VIEW_MODE_MAX_AGE_SECONDS,
      ...options,
    });
  }

  // Switching from a project page carries that project in, so the business
  // view opens on what the reader was already looking at.
  const project = form.get('project');
  if (typeof project === 'string' && isProjectId(project)) {
    response.cookies.set({
      name: BUSINESS_PROJECT_COOKIE,
      value: project,
      maxAge: BUSINESS_PROJECT_MAX_AGE_SECONDS,
      path: '/',
      sameSite: 'lax',
      secure,
    });
  }

  return response;
}
