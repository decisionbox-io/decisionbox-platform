'use client';

// A run's video briefing in the business view (Can, 23 Dec: the videos ship
// with the new business view). The same video, state and disclosure as the
// full view's panel (components/execsummary/VideoBriefing), in this view's
// own kit. Making it again is left to the full view, as every write is.
//
// `compact` is the Feed's: the video when it is ready, one line while it is
// being made, and nothing otherwise — why a run has no video is for the
// summary's own page.

import { IconDownload } from '@tabler/icons-react';
import {
  VIDEO_DISCLOSURE,
  VideoPlayer,
  formatDuration,
  useVideoBriefing,
} from '@/components/execsummary/VideoBriefing';
import { videoApi } from '@/lib/video-api';

const quiet = { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dbx-text-tertiary)' } as const;

export default function BusinessVideo({ discoveryId, compact = false }: { discoveryId: string; compact?: boolean }) {
  const { state, making } = useVideoBriefing(discoveryId);
  if (!state) return null;
  const ready = state.status === 'ready';
  if (compact && !ready && !making) return null;

  return (
    <section
      data-testid="b-video"
      // On the summary's page it is a panel of its own above the document;
      // in the Feed it sits inside the summary's card.
      className={compact ? undefined : 'dbx-b-panel'}
      style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: compact ? 0 : 16 }}
    >
      {!compact && (
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
          <span className="dbx-b-eyebrow">
            Video briefing{ready && state.duration_seconds ? ` · ${formatDuration(state.duration_seconds)}` : ''}
          </span>
          {ready && (
            <a
              href={videoApi.fileUrl(discoveryId, state.completed_at)}
              download={`video-briefing-${discoveryId}.mp4`}
              data-testid="b-video-download"
              className="dbx-b-btn dbx-b-btn-link"
              style={{ fontSize: 13 }}
            >
              <IconDownload size={14} />
              Download
            </a>
          )}
        </div>
      )}
      {ready && <VideoPlayer discoveryId={discoveryId} state={state} maxHeight={compact ? 420 : 520} />}
      {making && (
        <p data-testid="b-video-making" style={quiet}>
          The video briefing of this run is being made. It appears here when it is ready.
        </p>
      )}
      {!ready && !making && <p style={quiet}>{state.reason || 'There is no video briefing for this run.'}</p>}
      {ready && <p style={{ ...quiet, fontSize: 12, lineHeight: '16px' }}>{VIDEO_DISCLOSURE}</p>}
    </section>
  );
}
