'use client';

/**
 * VideoBriefing shows the run's video, made after the executive summary:
 * Jale opens and closes on camera and voices the validated findings in
 * between. Rendered only where the deployment has discovery videos switched
 * on; a run without a video shows nothing.
 */

import { useCallback, useEffect, useState } from 'react';
import { Anchor, Button, Group, Loader, Paper, Stack, Text } from '@mantine/core';
import { IconDownload, IconMovie, IconRefresh } from '@tabler/icons-react';
import { videoApi, type VideoState } from '@/lib/video-api';

const POLL_MS = 15_000;

/**
 * A run's video, read and kept current while it is being made: shared by this
 * panel and the business view's own face of it, so both say the same thing.
 * `state` is null while unknown and when the run has no video.
 */
export function useVideoBriefing(discoveryId: string) {
  const [state, setState] = useState<VideoState | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setState(await videoApi.get(discoveryId));
    } catch {
      setState(null);
    }
  }, [discoveryId]);

  useEffect(() => {
    void load();
  }, [load]);

  const making = state?.status === 'queued' || state?.status === 'building';
  useEffect(() => {
    if (!making) return;
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [making, load]);

  const regenerate = async () => {
    setBusy(true);
    try {
      await videoApi.regenerate(discoveryId);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return { state, making, busy, regenerate };
}

/** The player itself, with its poster and captions. */
export function VideoPlayer({ discoveryId, state, maxHeight = 520 }: { discoveryId: string; state: VideoState; maxHeight?: number }) {
  return (
    <video
      controls
      preload="metadata"
      poster={videoApi.posterUrl(discoveryId, state.completed_at)}
      src={videoApi.fileUrl(discoveryId, state.completed_at)}
      data-testid="video-player"
      style={{ display: 'block', width: '100%', maxHeight, borderRadius: 8, background: '#07090D' }}
    >
      {state.has_captions && <track kind="captions" src={videoApi.captionsUrl(discoveryId, state.completed_at)} srcLang={state.language_code || 'en'} label={state.language || 'Captions'} default />}
    </video>
  );
}

/** Said under every video: the presenter is not a person. */
export const VIDEO_DISCLOSURE = 'AI-generated: the presenter is an AI voice and avatar. The findings come from this run\u2019s validated results.';

export default function VideoBriefing({ discoveryId, canRegenerate }: { discoveryId: string; canRegenerate: boolean }) {
  const { state, making, busy, regenerate } = useVideoBriefing(discoveryId);

  if (!state) return null;

  return (
    <Paper withBorder radius="md" p="md" data-testid="video-briefing">
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <Group gap={8}>
            <IconMovie size={18} />
            <Text fw={600}>Video briefing</Text>
            {state.status === 'ready' && state.duration_seconds ? (
              <Text size="sm" c="dimmed">
                {formatDuration(state.duration_seconds)}
              </Text>
            ) : null}
          </Group>
          <Group gap="xs">
            {state.status === 'ready' && (
              <Anchor href={videoApi.fileUrl(discoveryId, state.completed_at)} download={`video-briefing-${discoveryId}.mp4`} size="sm">
                <Group gap={4}>
                  <IconDownload size={14} />
                  Download
                </Group>
              </Anchor>
            )}
            {canRegenerate && !making && (
              <Button size="xs" variant="subtle" leftSection={<IconRefresh size={14} />} loading={busy} onClick={regenerate}>
                Make it again
              </Button>
            )}
          </Group>
        </Group>

        {state.status === 'ready' && <VideoPlayer discoveryId={discoveryId} state={state} />}

        {making && (
          <Group gap="xs">
            <Loader size="xs" />
            <Text size="sm" c="dimmed">
              The video briefing of this run is being made. It appears here when it is ready.
            </Text>
          </Group>
        )}

        {(state.status === 'failed' || state.status === 'skipped') && (
          <Text size="sm" c="dimmed">
            {state.reason || 'There is no video briefing for this run.'}
          </Text>
        )}

        {state.status === 'ready' && (
          <Text size="xs" c="dimmed">
            {VIDEO_DISCLOSURE}
          </Text>
        )}
      </Stack>
    </Paper>
  );
}

export function formatDuration(s: number): string {
  // Whole seconds, as the player counts them: 142.9 s is 2:22 on both.
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}
