/** @jest-environment jsdom */

import {
  FOLDER_MIME,
  GDRIVE_SCOPES,
  toPickedItems,
} from '@/components/connectors/google-drive-picker';
import { loadScript, resetScriptCacheForTest } from '@/lib/load-script';
import { canSync, isGroupSource, SOURCE_TYPE_GDRIVE, Source } from '@/lib/sources-api';

describe('toPickedItems', () => {
  it('normalizes files and folders', () => {
    const got = toPickedItems([
      { id: 'folder-1', name: 'Marketing', mimeType: FOLDER_MIME },
      { id: 'file-1', name: 'runbook.docx', mimeType: 'application/vnd...docx' },
    ]);
    expect(got).toEqual([
      { external_id: 'folder-1', is_folder: true, name: 'Marketing', mime_type: FOLDER_MIME },
      { external_id: 'file-1', is_folder: false, name: 'runbook.docx', mime_type: 'application/vnd...docx' },
    ]);
  });

  it('treats the picker\'s own type=folder as a folder', () => {
    const [item] = toPickedItems([{ id: 'f', name: 'F', type: 'folder' }]);
    expect(item.is_folder).toBe(true);
  });

  it('carries shared-drive and link-share identifiers when present', () => {
    const [item] = toPickedItems([
      { id: 'f', name: 'F', mimeType: 'text/csv', driveId: 'sd-1', resourceKey: 'rk-1' },
    ]);
    expect(item.drive_id).toBe('sd-1');
    expect(item.resource_key).toBe('rk-1');
  });

  it('omits drive_id / resource_key when absent rather than sending empty strings', () => {
    const [item] = toPickedItems([{ id: 'f', name: 'F', mimeType: 'text/csv' }]);
    expect(item).not.toHaveProperty('drive_id');
    expect(item).not.toHaveProperty('resource_key');
  });

  it('falls back to the id when the picker omits a name', () => {
    const [item] = toPickedItems([{ id: 'f' }]);
    expect(item.name).toBe('f');
    expect(item.mime_type).toBe('');
  });

  it('drops documents without an id — they cannot be enumerated', () => {
    expect(toPickedItems([{ id: '' }, { id: 'ok' }])).toHaveLength(1);
  });

  it('handles an undefined payload (picker cancelled)', () => {
    expect(toPickedItems(undefined)).toEqual([]);
  });
});

describe('scope model', () => {
  it('requests both scopes at consent so the backend can down-scope the browser token', () => {
    expect(GDRIVE_SCOPES).toContain('drive.file');
    expect(GDRIVE_SCOPES).toContain('drive.readonly');
  });
});

describe('loadScript', () => {
  beforeEach(() => {
    resetScriptCacheForTest();
    document.head.innerHTML = '';
  });

  it('injects the tag once and resolves on load', async () => {
    const promise = loadScript('https://example.test/a.js');
    const tags = document.head.querySelectorAll('script');
    expect(tags).toHaveLength(1);
    tags[0].onload?.(new Event('load'));
    await expect(promise).resolves.toBeUndefined();
  });

  it('shares one tag across concurrent callers', async () => {
    const a = loadScript('https://example.test/b.js');
    const b = loadScript('https://example.test/b.js');
    expect(document.head.querySelectorAll('script')).toHaveLength(1);
    document.head.querySelector('script')!.onload?.(new Event('load'));
    await Promise.all([a, b]);
  });

  it('rejects on error and lets a later call retry', async () => {
    const failing = loadScript('https://example.test/c.js');
    document.head.querySelector('script')!.onerror?.(new Event('error'));
    await expect(failing).rejects.toThrow(/Failed to load/);

    // The failure is not cached: a retry injects a fresh tag.
    const retry = loadScript('https://example.test/c.js');
    const tags = document.head.querySelectorAll('script');
    expect(tags).toHaveLength(1);
    tags[0].onload?.(new Event('load'));
    await expect(retry).resolves.toBeUndefined();
  });
});

describe('group-source helpers', () => {
  const base: Pick<Source, 'type' | 'status'> = { type: SOURCE_TYPE_GDRIVE, status: 'ready' };

  it('identifies group sources by type', () => {
    expect(isGroupSource({ type: SOURCE_TYPE_GDRIVE })).toBe(true);
    expect(isGroupSource({ type: 'docx' })).toBe(false);
    expect(isGroupSource({ type: 'note' })).toBe(false);
  });

  it.each(['ready', 'failed', 'partial'] as const)('allows sync from terminal status %s', (status) => {
    expect(canSync({ ...base, status })).toBe(true);
  });

  it.each(['pending', 'processing', 'syncing'] as const)('blocks sync while %s', (status) => {
    expect(canSync({ ...base, status })).toBe(false);
  });

  it('never allows syncing a non-group source', () => {
    expect(canSync({ type: 'docx', status: 'ready' })).toBe(false);
  });
});
