'use client';

// Tells usage analytics (#539) when the global Ask side panel is open and on
// which project. Mounted next to the panel, inside its provider. Renders
// nothing.

import { useEffect } from 'react';
import { useChatDrawer } from '@/components/ask/ChatDrawerProvider';
import { setAskPanelProject } from '@/lib/usage-ask-panel';

export default function AskPanelReporter(): null {
  const ctx = useChatDrawer();
  const project = ctx?.open && ctx.projectId ? ctx.projectId : null;
  useEffect(() => {
    setAskPanelProject(project);
    return () => setAskPanelProject(null);
  }, [project]);
  return null;
}
