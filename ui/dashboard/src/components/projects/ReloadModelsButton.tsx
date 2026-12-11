'use client';

/**
 * The "Reload models" control for ONE layer's connection, withheld unless
 * the server can answer about that connection as it stands.
 *
 * Two questions were being asked as one. `needsReload` says the list on
 * screen is not usable — empty, or an error. `connectionReady` says the
 * server can be asked at all: a connection the form has moved away from, or
 * one whose credential has not landed, is answered by nothing the server
 * holds. Offering the control on the first question alone put an enabled
 * button in front of a call that returns immediately — no request, no
 * message, no change — which is the same dead end as a disabled Save with
 * nothing saying why.
 *
 * It exists as a component, like LayerConnectionTest, because the control
 * was rendered at two call sites and both asked the narrow question. A third
 * gets the guard by using this.
 */

import { Button } from '@mantine/core';
import { DEFAULT_LAYER, UseLiveLayerModels } from './useLiveLayerModels';

export interface ReloadModelsButtonProps {
  /** The shared model-list instance, which owns both questions. */
  live: UseLiveLayerModels;
  /** The entry the layer resolves to. No entry, no list to reload. */
  entryId?: string;
  /** Omitted for the project's default row. */
  layer?: string;
}

export function ReloadModelsButton({ live, entryId, layer = DEFAULT_LAYER }: ReloadModelsButtonProps) {
  if (!entryId) return null;
  if (!live.needsReload(entryId, layer) || !live.connectionReady(entryId)) return null;
  return (
    <Button
      variant="subtle"
      size="compact-xs"
      onClick={() => { void live.reloadModelsFor(entryId, layer); }}
    >
      Reload models
    </Button>
  );
}

export default ReloadModelsButton;
