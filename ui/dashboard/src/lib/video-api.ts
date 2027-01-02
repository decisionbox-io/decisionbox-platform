// Client for a run's video briefing (videosummary/handler).

export type VideoStatus = 'queued' | 'building' | 'ready' | 'failed' | 'skipped';

export interface VideoState {
  status: VideoStatus;
  reason?: string;
  language?: string;
  language_code?: string;
  duration_seconds?: number;
  has_captions: boolean;
  created_at: string;
  completed_at?: string;
}

const withVersion = (url: string, version?: string) => (version ? `${url}?v=${encodeURIComponent(version)}` : url);

const base = (discoveryId: string) => `/api/v1/discoveries/${encodeURIComponent(discoveryId)}/video`;

export const videoApi = {
  // get returns the run's video state, or null when the run has no video.
  async get(discoveryId: string): Promise<VideoState | null> {
    const res = await fetch(base(discoveryId), { headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`video: ${res.status}`);
    return (await res.json()) as VideoState;
  },
  async regenerate(discoveryId: string): Promise<void> {
    const res = await fetch(`${base(discoveryId)}/regenerate`, { method: 'POST' });
    if (!res.ok && res.status !== 409) throw new Error(`video regenerate: ${res.status}`);
  },
  // The version (the video's completed_at) changes the address when a video
  // is made again, so a browser never plays a cached earlier one.
  fileUrl: (discoveryId: string, version?: string) => withVersion(`${base(discoveryId)}/file`, version),
  posterUrl: (discoveryId: string, version?: string) => withVersion(`${base(discoveryId)}/poster`, version),
  captionsUrl: (discoveryId: string, version?: string) => withVersion(`${base(discoveryId)}/captions`, version),
};
