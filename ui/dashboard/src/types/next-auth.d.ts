import 'next-auth';

type AuthError = 'RefreshAccessTokenError';

declare module 'next-auth' {
  interface Session {
    apiToken?: string;
    roles?: string[];
    error?: AuthError;
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    apiToken?: string;
    // Kept for RP-initiated logout (id_token_hint), read server-side by
    // decoding the session cookie. Intentionally NOT added to Session so it is
    // never exposed to the browser via /api/auth/session (advanced RBAC #321).
    idToken?: string;
    refreshToken?: string;
    apiTokenExp?: number;
    roles?: string[];
    error?: AuthError;
  }
}
