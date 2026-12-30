// Enterprise API client for the license endpoints surfaced by
// decisionbox-enterprise/license/api.go. Uses the same fetch / proxy
// pattern as governance-api.ts.
//
// The TypeScript types below are intended to mirror the Go-side
// DBXClaims / StatusReport one-to-one. TypeScript can't validate
// runtime JSON shapes, so server-side drift won't fail at compile
// time; the contract is enforced by review + the unit tests in
// __tests__/license-api.test.ts. If we ever need stronger guarantees
// add a runtime schema (zod, valibot) at the request boundary.

const API_BASE = '';

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: { ...headers, ...(options?.headers as Record<string, string>) },
    });
  } catch (err) {
    // Network / proxy failure — surfacing the raw TypeError("Failed
    // to fetch") is unactionable. Match the wording used by the
    // other ui/src/lib/*-api.ts clients (governance, sources, slack)
    // so dashboard error toasts read consistently.
    throw new Error(
      `Cannot connect to DecisionBox API. ` +
      `Make sure the API is running. ` +
      `Original error: ${(err as Error).message}`
    );
  }

  // Handlers in license/api.go always write a JSON body — including
  // for error responses — so we can decode unconditionally except
  // for 204 (which they don't currently produce).
  if (res.status === 204) {
    return undefined as T;
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    // Non-JSON response (proxy/ingress HTML 404, gateway timeout
    // page, etc). Still attach the HTTP status so callers can
    // branch on err.status without parsing the message — the
    // banner uses status===404 to stop polling on community-OSS
    // dashboards where the enterprise API isn't behind the proxy.
    const e = new Error(`license api: non-JSON response (status ${res.status})`) as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  if (!res.ok) {
    // Match the fallback wording used by governance / slack /
    // sources clients ("API error: <status>") so toast copy is
    // uniform when the server doesn't return an `error` field.
    const err = (json as { error?: string }).error ?? `API error: ${res.status}`;
    const e = new Error(err) as Error & { status?: number };
    e.status = res.status;
    throw e;
  }
  return json as T;
}

// --- Types ---

// Status mirrors decisionbox-enterprise/license.Status.
export type LicenseStatus =
  | 'active'
  | 'grace'
  | 'expired-past-grace'
  | 'missing'
  | 'not-yet-valid';

// DBXClaims mirrors decisionbox-enterprise/license.DBXClaims. Only
// the fields the dashboard renders are typed; extra fields the API
// might add later are ignored on parse.
export interface DBXClaims {
  iss: string;
  sub: string;
  aud: string;
  iat: number;
  nbf: number;
  exp: number;
  jti?: string;
  dbx_features: string[];
  dbx_max_users: number;
  dbx_max_projects: number;
  dbx_max_data_sources: number;
  dbx_max_deployments: number;
  dbx_grace_days?: number;
  dbx_customer_name?: string;
  dbx_contact_email?: string;
  dbx_principal_ttl_days?: number;
}

// StatusReport mirrors decisionbox-enterprise/license.StatusReport.
// claims is omitted when status is 'missing'.
export interface StatusReport {
  status: LicenseStatus;
  claims?: DBXClaims;
  grace_until?: string;       // RFC3339, omitted on missing
  days_until_expiry: number;  // negative when expired
  days_until_grace_end: number;
  computed_at: string;        // RFC3339
}

// PublicKeyFingerprint mirrors the api.go shape — first 16 hex of
// SHA-256 over the embedded public key bytes.
export interface PublicKeyFingerprint {
  kid: string;
  alg: string;
  fingerprint: string;
  active: boolean;
  revoked?: boolean;
  added?: string;
}

// --- Client ---

export const licenseApi = {
  /** GET /api/v1/license — returns the current StatusReport. */
  get(): Promise<StatusReport> {
    return request<StatusReport>('/api/v1/license');
  },

  /** POST /api/v1/license — install or renew a license. Admin only. */
  install(jwt: string): Promise<StatusReport> {
    return request<StatusReport>('/api/v1/license', {
      method: 'POST',
      body: JSON.stringify({ jwt }),
    });
  },

  /** GET /api/v1/license/public-keys — embedded keyset fingerprints. Admin only. */
  publicKeys(): Promise<{ keys: PublicKeyFingerprint[] }> {
    return request<{ keys: PublicKeyFingerprint[] }>('/api/v1/license/public-keys');
  },
};

// --- Helpers ---

/** isReadOnly reports whether the deployment is in read-only mode. */
export function isReadOnly(report: StatusReport | null): boolean {
  return report?.status === 'expired-past-grace';
}

/** isActive reports whether the license currently grants entitlements. */
export function isActive(report: StatusReport | null): boolean {
  return report?.status === 'active' || report?.status === 'grace';
}

/** statusLabel returns the human-readable label for a status badge. */
export function statusLabel(s: LicenseStatus): string {
  switch (s) {
    case 'active': return 'Active';
    case 'grace': return 'Grace';
    case 'expired-past-grace': return 'Expired';
    case 'not-yet-valid': return 'Not yet valid';
    case 'missing': return 'No license';
  }
}

/** statusColor returns the Mantine color name for a status badge. */
export function statusColor(s: LicenseStatus): 'green' | 'yellow' | 'red' | 'gray' | 'blue' {
  switch (s) {
    case 'active': return 'green';
    case 'grace': return 'yellow';
    case 'expired-past-grace': return 'red';
    case 'not-yet-valid': return 'blue';
    case 'missing': return 'gray';
  }
}
