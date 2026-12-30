'use client';

// After "Save and finish later" on a project still waiting for its data, the
// page the reader lands on says where to find it again (getting-started
// design, D1). Shown once, until closed or the next page.

import { useEffect, useState } from 'react';
import { IconCheck, IconX } from '@tabler/icons-react';

const KEY = 'dbx-setup-saved';

/** Remembers, for the next page, the name of the project just put aside. */
export function rememberSaved(name: string): void {
  try {
    sessionStorage.setItem(KEY, name);
  } catch {
    /* Blocked storage: no notice. */
  }
}

function takeSaved(): string | null {
  try {
    const name = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return name;
  } catch {
    return null;
  }
}

export default function SetupSavedNotice() {
  const [name, setName] = useState<string | null>(null);
  // Read after mounting: the server has no session storage.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setName(takeSaved()), []);
  if (!name) return null;
  return (
    <div className="dbx-b-savednotice" role="status" data-testid="b-setup-saved">
      <IconCheck size={18} aria-hidden />
      <p>
        <b>{name} is saved.</b> To finish it, open the project menu and choose New project.
      </p>
      <button type="button" aria-label="Close" onClick={() => setName(null)}>
        <IconX size={18} />
      </button>
    </div>
  );
}
