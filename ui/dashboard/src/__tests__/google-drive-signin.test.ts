/** @jest-environment jsdom */

import { createGoogleDrivePicker, GDRIVE_SCOPES } from '@/components/connectors/google-drive-picker';

// loadGis injects Google's script tag and waits for onload, which never fires in
// jsdom. The SDK itself is stubbed below, so the load is all we skip.
jest.mock('@/lib/load-script', () => ({
  ...jest.requireActual('@/lib/load-script'),
  loadScript: jest.fn().mockResolvedValue(undefined),
}));

type CodeClientConfig = {
  client_id: string;
  scope: string;
  ux_mode: string;
  select_account?: boolean;
  redirect_uri?: string;
  callback: (resp: { code?: string; error?: string }) => void;
};

const initCodeClient = jest.fn();

const CONFIG = { client_id: 'cid', api_key: 'key', app_id: '123' };

beforeEach(() => {
  initCodeClient.mockReset().mockImplementation((cfg: CodeClientConfig) => ({
    requestCode: () => cfg.callback({ code: 'auth-code' }),
  }));
  (window as unknown as { google: unknown }).google = {
    accounts: { oauth2: { initCodeClient } },
  };
});

function lastConfig(): CodeClientConfig {
  return initCodeClient.mock.calls[0][0] as CodeClientConfig;
}

it('returns only the authorization code', async () => {
  const picker = createGoogleDrivePicker(CONFIG);
  // The redirect URI is backend config, resolved server-side — sign-in never
  // carries one to the browser.
  await expect(picker.signIn()).resolves.toEqual({ code: 'auth-code' });
});

// signIn is only reached from "Sign in to another Google account…", so the
// account Google already has a session for is the one the user does not want.
// GIS defaults select_account to false and would silently reuse it.
it('asks Google to prompt for an account', async () => {
  await createGoogleDrivePicker(CONFIG).signIn();
  expect(lastConfig().select_account).toBe(true);
});

// In popup mode GIS derives redirect_uri from the calling page's origin; passing
// one is only meaningful for ux_mode 'redirect', and a wrong value here is what
// makes Google reject the backend's code exchange.
it('uses popup mode and sends no redirect_uri of its own', async () => {
  await createGoogleDrivePicker(CONFIG).signIn();
  const cfg = lastConfig();
  expect(cfg.ux_mode).toBe('popup');
  expect(cfg).not.toHaveProperty('redirect_uri');
  expect(cfg.scope).toBe(GDRIVE_SCOPES);
  expect(cfg.client_id).toBe('cid');
});

it('rejects when the user dismisses the popup', async () => {
  initCodeClient.mockImplementation((cfg: CodeClientConfig) => ({
    requestCode: () => cfg.callback({ error: 'access_denied' }),
  }));
  await expect(createGoogleDrivePicker(CONFIG).signIn()).rejects.toThrow('access_denied');
});
