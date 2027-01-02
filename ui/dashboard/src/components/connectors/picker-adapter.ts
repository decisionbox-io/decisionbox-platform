// Provider-agnostic adapter around a vendor's *native* file picker.
//
// The native picker is deliberately kept rather than replaced by an in-app file
// browser: it is what makes a per-file OAuth grant possible, and it is the
// surface each vendor's users already trust. Wrapping it behind this interface
// means adding OneDrive/SharePoint later is a new adapter, not a shell rewrite.

import type { PickedItem } from '@/lib/sources-api';

// AuthorizationCode is the result of a provider sign-in. The backend exchanges
// it for a durable grant; the browser never sees a refresh token. The redirect
// URI the exchange presents is the deployment's registered origin, resolved from
// instance config server-side — it is never carried from the browser.
export interface AuthorizationCode {
  code: string;
}

export interface PickerAdapter {
  // kind matches the backend connector kind (e.g. "gdrive").
  readonly kind: string;

  // signIn opens the provider's consent flow and resolves with an OAuth
  // authorization code for the backend to exchange.
  signIn(): Promise<AuthorizationCode>;

  // pick opens the native picker with a short-lived, least-privilege access
  // token and resolves with the normalized selection. Resolves with an empty
  // array when the user cancels.
  pick(accessToken: string): Promise<PickedItem[]>;
}
