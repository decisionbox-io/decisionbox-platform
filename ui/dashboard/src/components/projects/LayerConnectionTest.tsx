'use client';

/**
 * The connection test for ONE layer's connection, withheld unless the server
 * can answer about that connection as it stands.
 *
 * This exists so that asking cannot be separated from checking whether it is
 * safe to ask. The test runs server-side with the STORED credential against
 * the STORED connection, and those two come apart for one request's width
 * every time a connection is repointed and its key replaced — longer, if the
 * credential write fails. Testing in that window sends the previous host's
 * key to the new host.
 *
 * It was guarded at three call sites one review round at a time, and a fourth
 * was still unguarded after that. There is one component now, and the
 * readiness question lives inside it: a new place that wants to test a
 * layer's connection gets the guard by using this, and cannot get it wrong by
 * forgetting.
 */

import { DEFAULT_LLM_PROVIDER_ID } from '@/lib/api';
import { TestConnectionButton } from './WarehouseConfigPanel';
import { UseLiveLayerModels } from './useLiveLayerModels';

export interface LayerConnectionTestProps {
  projectId: string;
  /** The shared model-list instance, which owns the readiness question. */
  live: UseLiveLayerModels;
  /**
   * The provider entry the layer resolves to AS STORED — not the one the
   * draft form selects. The server will test what it has.
   */
  entryId?: string;
  /** The layer to test, omitted for the project's default. */
  layer?: string;
  label?: string;
  /**
   * True while the server has never been given this entry at all. Distinct
   * from the hook's "the form has moved away from what is stored"; both
   * withhold the test.
   */
  entryUnsaved?: boolean;
}

export function LayerConnectionTest({
  projectId, live, entryId, layer, label, entryUnsaved,
}: LayerConnectionTestProps) {
  const id = entryId || DEFAULT_LLM_PROVIDER_ID;
  if (entryUnsaved || !live.connectionReady(id)) return null;
  return <TestConnectionButton projectId={projectId} target="llm" layer={layer} label={label} />;
}

export default LayerConnectionTest;
