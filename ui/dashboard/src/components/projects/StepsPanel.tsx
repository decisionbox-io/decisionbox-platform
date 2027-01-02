// StepsPanel hides the agentic tool-step transcript (SQL queries, insight
// searches, schema lookups) behind a collapsed-by-default toggle so the answer
// stays the focus. The customer expands it to review how the answer was
// produced. The step count stays visible in the toggle even while collapsed, so
// a streaming turn still shows progress.
'use client';

import { useState } from 'react';
import { IconChevronRight } from '@tabler/icons-react';
import type { ToolEvent } from '@/lib/ask-api';
import ToolEventTranscript from './ToolEventTranscript';

export default function StepsPanel({ events }: { events: ToolEvent[] }) {
  const [open, setOpen] = useState(false);
  if (!events || events.length === 0) return null;
  const n = events.length;
  return (
    <div style={{ marginBottom: 12 }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          background: 'none', border: 'none', padding: 0, cursor: 'pointer',
          fontFamily: 'inherit', fontSize: 12, color: 'var(--db-text-tertiary)',
        }}
      >
        <IconChevronRight
          size={14}
          style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms ease', flexShrink: 0 }}
        />
        {open ? 'Hide' : 'Show'} steps ({n})
      </button>
      {open && (
        <div style={{ marginTop: 8 }}>
          <ToolEventTranscript events={events} />
        </div>
      )}
    </div>
  );
}
