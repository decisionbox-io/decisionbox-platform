// Capability resolution — fetches the deployment's feature-availability map from
// the server (GET /api/v1/capabilities), a single non-audited call that reports
// every gated feature's real state (env flag AND license entitlement, computed
// the same way each plugin gates). The dashboard reads this once instead of
// probing each feature's route, so there is no audit-trail noise and no
// per-feature request fan-out.

import { FEATURES } from '@/lib/features';

export type DeploymentMode = 'cloud' | 'onprem';

export interface CapabilityState {
  mode: DeploymentMode;
  // enabled maps FeatureKey → available on this deployment. A missing key is
  // treated as unknown (not enabled) by consumers.
  enabled: Record<string, boolean>;
  // upgradeUrl is the cloud "create a new deployment" target; contactUrl is the
  // on-prem "contact us" target.
  upgradeUrl: string;
  contactUrl: string;
  // failed marks the fail-open guess made when the endpoint could not be read:
  // a re-check that fails keeps the map it already had rather than this.
  failed?: boolean;
}

const CAPABILITIES_PATH = '/api/v1/capabilities';

// Env-overridable client fallbacks, used only when the server response omits a
// field or the endpoint is unreachable. The server response is authoritative.
const DEFAULT_CONTACT_URL = 'mailto:sales@decisionbox.io';
const DEFAULT_UPGRADE_URL = 'https://cloud.decisionbox.io';

export function deploymentMode(): DeploymentMode {
  return process.env.NEXT_PUBLIC_DEPLOYMENT_MODE === 'cloud' ? 'cloud' : 'onprem';
}
function envUpgradeUrl(): string {
  return process.env.NEXT_PUBLIC_UPGRADE_URL || DEFAULT_UPGRADE_URL;
}
function envContactUrl(): string {
  return process.env.NEXT_PUBLIC_CONTACT_URL || DEFAULT_CONTACT_URL;
}

// failOpenMap marks every registered feature available. Used only when the
// endpoint is unreachable — it is co-located with the API, so if it can't be
// reached the API itself is down and pages fail on their own; walling every
// feature behind an upgrade page would be strictly worse.
function failOpenMap(): Record<string, boolean> {
  return Object.fromEntries(FEATURES.map((f) => [f.key, true]));
}

// initialCapabilityState is the synchronously-known state used before the fetch
// resolves (empty map → consumers show a spinner / link optimistically).
export function initialCapabilityState(): CapabilityState {
  return { mode: deploymentMode(), enabled: {}, upgradeUrl: envUpgradeUrl(), contactUrl: envContactUrl() };
}

interface CapabilitiesResponse {
  deployment_mode?: string;
  upgrade_url?: string;
  contact_url?: string;
  features?: Record<string, boolean>;
}

// resolveCapabilities fetches the availability map once. On any error it fails
// open (see failOpenMap).
export async function resolveCapabilities(): Promise<CapabilityState> {
  try {
    const res = await fetch(CAPABILITIES_PATH, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`capabilities: ${res.status}`);
    const body = (await res.json()) as CapabilitiesResponse;
    return {
      mode: body?.deployment_mode === 'cloud' ? 'cloud' : 'onprem',
      enabled: body?.features && typeof body.features === 'object' ? body.features : failOpenMap(),
      upgradeUrl: body?.upgrade_url || envUpgradeUrl(),
      contactUrl: body?.contact_url || envContactUrl(),
    };
  } catch {
    return { ...initialCapabilityState(), enabled: failOpenMap(), failed: true };
  }
}
