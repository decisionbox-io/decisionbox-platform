'use client';

// "Save to list" on a finding's page: the same list menu as the full view's
// bookmark (AddToListMenu), behind a word rather than an icon.

import { useEffect, useState } from 'react';
import { IconBookmark, IconBookmarkFilled } from '@tabler/icons-react';
import { api } from '@/lib/api';
import AddToListMenu from '@/components/lists/AddToListMenu';
import type { FindingKind } from '@/lib/business/finding';

export default function SaveToList({
  projectId,
  discoveryId,
  kind,
  findingId,
}: {
  projectId: string;
  discoveryId: string;
  kind: FindingKind;
  findingId: string;
}) {
  const [containing, setContaining] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .listsContaining(projectId, kind, findingId)
      .then((ids) => {
        if (!cancelled) setContaining(ids || []);
      })
      .catch(() => {
        if (!cancelled) setContaining([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, kind, findingId]);
  const saved = (containing?.length ?? 0) > 0;
  const Icon = saved ? IconBookmarkFilled : IconBookmark;
  return (
    <AddToListMenu
      projectId={projectId}
      discoveryId={discoveryId}
      targetType={kind}
      targetId={findingId}
      onMembershipChange={setContaining}
    >
      <span
        role="button"
        tabIndex={0}
        data-testid="b-save-to-list"
        // The portal's outline button.
        className="dbx-b-btn dbx-b-btn-outline"
      >
        <Icon size={16} style={{ color: saved ? 'var(--dbx-accent)' : 'var(--dbx-text-secondary)' }} />
        {saved ? `Saved to ${containing!.length === 1 ? 'a list' : `${containing!.length} lists`}` : 'Save to list'}
      </span>
    </AddToListMenu>
  );
}
