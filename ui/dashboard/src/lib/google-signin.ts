// The Google half of getting an authorization code, shared by everything on the
// deployment that connects to Google.
//
// Google Identity Services is not Drive-specific: the same code client serves a
// data source signing in to Analytics. Only the requested scopes differ, so this
// takes them as an argument and nothing here knows what the code is for.
//
// # Why there is no redirect and no state
//
// ux_mode 'popup' hands the code back to a JavaScript callback in the page the
// user is already on. Nothing navigates, so there is no callback route for an
// attacker to trigger and no state parameter to bind one — state exists to tie a
// top-level redirect back to the request that started it, and there is no
// redirect here. The code is posted to an authenticated endpoint that already
// knows which project it is for.
//
// The code is still issued against the calling page's origin, which is why the
// deployment registers that origin as an authorized redirect URI: the backend
// presents exactly that value at the exchange, from its own configuration rather
// than from anything sent from here.

import { loadScript } from './load-script';

/** GIS_SCRIPT is the Google Identity Services client library. */
export const GIS_SCRIPT = 'https://accounts.google.com/gsi/client';

interface CodeClient {
  requestCode(): void;
}

interface GoogleIdentity {
  accounts: {
    oauth2: {
      initCodeClient(cfg: {
        client_id: string;
        scope: string;
        ux_mode: string;
        select_account?: boolean;
        callback: (resp: { code?: string; error?: string; error_description?: string }) => void;
        error_callback?: (err: { type?: string; message?: string }) => void;
      }): CodeClient;
    };
  };
}

declare global {
  interface Window {
    // Google's client library defines one global and hangs every SDK off it.
    // Declared here with the identity half, because that is the half every
    // consumer needs; the Picker's namespace is Drive's and is read through a
    // cast where it is used.
    google?: GoogleIdentity;
  }
}

/** loadGis loads Google Identity Services and returns the global it defines. */
export async function loadGis(): Promise<GoogleIdentity> {
  await loadScript(GIS_SCRIPT);
  if (!window.google?.accounts?.oauth2) {
    throw new Error('Google Identity Services failed to initialize');
  }
  return window.google;
}

/**
 * consentScopes is what the popup asks for: the scopes the grant must carry,
 * plus the ones that only buy a label.
 *
 * The two are declared separately and requested together. The backend checks
 * the result against `scopes` alone, so a user who approves the data scope and
 * withholds their email address gets a connection that works and is labelled
 * with its source's name — which is the old behaviour, not a failure.
 */
export function consentScopes(auth: {
  scopes?: string[];
  identity_scopes?: string[];
}): string {
  // Both lists are coerced: Go serialises a nil slice as null, and a method
  // that requires no scopes is legal — the exchange accepts one. Spreading
  // null throws before the popup ever opens.
  return [...(auth.scopes || []), ...(auth.identity_scopes || [])].join(' ');
}

/**
 * requestGoogleCode opens Google's consent popup and resolves with the
 * authorization code it issues.
 *
 * `scope` is a space-separated list, and it is what the consent asks for —
 * Google lets a user approve some and withhold others, so the backend checks the
 * resulting grant against the same list rather than trusting the request.
 *
 * `selectAccount` forces the account chooser. Pass it whenever the caller means
 * "another account": left at Google's default the popup would silently reuse the
 * one already signed in, which is precisely the account the user is trying not
 * to pick.
 */
export async function requestGoogleCode(
  clientId: string,
  scope: string,
  selectAccount = true,
): Promise<string> {
  const google = await loadGis();
  return new Promise<string>((resolve, reject) => {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: clientId,
      scope,
      ux_mode: 'popup',
      select_account: selectAccount,
      callback: (resp) => {
        if (resp.code) {
          resolve(resp.code);
          return;
        }
        reject(new Error(resp.error_description || resp.error || 'Google sign-in was cancelled'));
      },
      error_callback: (err) => reject(new Error(err.message || err.type || 'Google sign-in failed')),
    });
    client.requestCode();
  });
}
