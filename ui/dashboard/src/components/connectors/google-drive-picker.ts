// Google Drive implementation of PickerAdapter: Google Identity Services for the
// OAuth code flow, and the native Google Picker for selection.

import type { PickedItem } from '@/lib/sources-api';
import { loadScript } from '@/lib/load-script';
import { GIS_SCRIPT, requestGoogleCode } from '@/lib/google-signin';
import { AuthorizationCode, PickerAdapter } from './picker-adapter';

export { GIS_SCRIPT };

export const GAPI_SCRIPT = 'https://apis.google.com/js/api.js';

// Both scopes are consented once. The backend down-scopes the browser's token to
// drive.file (per-file access to what the user picked); only the worker ever
// holds a drive.readonly token, and it never reaches the DOM.
export const GDRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly',
].join(' ');

export const FOLDER_MIME = 'application/vnd.google-apps.folder';

export interface GoogleDriveConfig {
  client_id: string;
  api_key: string;
  app_id: string;
}

// GooglePickerDocument is the subset of a picked document we consume.
export interface GooglePickerDocument {
  id: string;
  name?: string;
  mimeType?: string;
  type?: string;
  driveId?: string;
  resourceKey?: string;
}

// toPickedItems normalizes Google's picker payload into the provider-agnostic
// shape the backend stores. Documents without an id are dropped — they cannot be
// enumerated or downloaded.
export function toPickedItems(docs: GooglePickerDocument[] | undefined): PickedItem[] {
  if (!docs) return [];
  return docs
    .filter((d) => !!d.id)
    .map((d) => ({
      external_id: d.id,
      // Google reports folders either by MIME or by the picker's own `type`.
      is_folder: d.mimeType === FOLDER_MIME || d.type === 'folder',
      name: d.name || d.id,
      mime_type: d.mimeType || '',
      ...(d.driveId ? { drive_id: d.driveId } : {}),
      ...(d.resourceKey ? { resource_key: d.resourceKey } : {}),
    }));
}

// --- Minimal ambient types for the Google SDKs we touch ---

interface PickerResponse {
  action: string;
  docs?: GooglePickerDocument[];
}

interface DocsView {
  setIncludeFolders(v: boolean): DocsView;
  setSelectFolderEnabled(v: boolean): DocsView;
  setEnableDrives(v: boolean): DocsView;
}

interface PickerBuilder {
  setAppId(id: string): PickerBuilder;
  setDeveloperKey(key: string): PickerBuilder;
  setOAuthToken(token: string): PickerBuilder;
  addView(view: DocsView): PickerBuilder;
  enableFeature(feature: string): PickerBuilder;
  setCallback(cb: (data: PickerResponse) => void): PickerBuilder;
  build(): { setVisible(v: boolean): void };
}

interface GoogleGlobal {
  picker: {
    Action: { PICKED: string; CANCEL: string };
    Feature: { MULTISELECT_ENABLED: string; SUPPORT_DRIVES: string };
    ViewId: { DOCS: string };
    DocsView: new (viewId: string) => DocsView;
    PickerBuilder: new () => PickerBuilder;
  };
}

interface GapiGlobal {
  load(lib: string, cfg: { callback: () => void; onerror?: () => void }): void;
}

declare global {
  interface Window {
    gapi?: GapiGlobal;
  }
}

// pickerGlobal reads the Picker namespace off the shared google global. The
// global is declared with the identity half (lib/google-signin); this half
// belongs to Drive and is loaded separately by gapi, so it is read through a
// cast rather than widening the declaration for everyone.
function pickerGlobal(): GoogleGlobal | undefined {
  return window.google as unknown as GoogleGlobal | undefined;
}

async function loadPicker(): Promise<GoogleGlobal> {
  await loadScript(GAPI_SCRIPT);
  if (!window.gapi) {
    throw new Error('Google API loader failed to initialize');
  }
  const gapi = window.gapi;
  await new Promise<void>((resolve, reject) => {
    gapi.load('picker', {
      callback: () => resolve(),
      onerror: () => reject(new Error('Failed to load the Google Picker')),
    });
  });
  const g = pickerGlobal();
  if (!g?.picker) {
    throw new Error('Google Picker failed to initialize');
  }
  return g;
}

// createGoogleDrivePicker builds the adapter from the deployment's registered
// app credentials (served by the instance-config endpoint at runtime — they are
// operator configuration, not build-time env).
export function createGoogleDrivePicker(config: GoogleDriveConfig): PickerAdapter {
  return {
    kind: 'gdrive',

    // Drive's only say in the sign-in is which scopes it asks for. select_account
    // is left at its default of true because signIn is reached from "Sign in to
    // another Google account…", so the account already signed in to Google is
    // precisely the one the user does not want.
    async signIn(): Promise<AuthorizationCode> {
      return { code: await requestGoogleCode(config.client_id, GDRIVE_SCOPES) };
    },

    async pick(accessToken: string): Promise<PickedItem[]> {
      const google = await loadPicker();
      const { picker } = google;

      // My Drive + Shared with me, with folders selectable; and a second view
      // covering Shared Drives.
      const myDrive = new picker.DocsView(picker.ViewId.DOCS)
        .setIncludeFolders(true)
        .setSelectFolderEnabled(true);
      const sharedDrives = new picker.DocsView(picker.ViewId.DOCS)
        .setIncludeFolders(true)
        .setSelectFolderEnabled(true)
        .setEnableDrives(true);

      return new Promise<PickedItem[]>((resolve, reject) => {
        try {
          const built = new picker.PickerBuilder()
            .setAppId(config.app_id)
            .setDeveloperKey(config.api_key)
            .setOAuthToken(accessToken)
            .addView(myDrive)
            .addView(sharedDrives)
            .enableFeature(picker.Feature.MULTISELECT_ENABLED)
            .enableFeature(picker.Feature.SUPPORT_DRIVES)
            .setCallback((data) => {
              if (data.action === picker.Action.PICKED) {
                resolve(toPickedItems(data.docs));
              } else if (data.action === picker.Action.CANCEL) {
                resolve([]);
              }
            })
            .build();
          built.setVisible(true);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
  };
}
