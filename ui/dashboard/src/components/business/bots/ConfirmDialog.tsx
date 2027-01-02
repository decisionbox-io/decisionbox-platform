'use client';

// "Are you sure?" before something of a bot's is deleted: a schedule, an
// alert, something it keeps in mind. Escape, Cancel and the backdrop all
// keep it; only the red button goes ahead. Cancel has the focus, so Enter
// does not delete by accident.

import { useEffect, useRef, useState } from 'react';

const button: React.CSSProperties = {
  // The portal's outline button: 36px, 10px corners, input border, ink.
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  height: 36,
  padding: '0 14px',
  borderRadius: 'var(--dbx-radius)',
  border: '1px solid var(--dbx-border-strong)',
  background: 'var(--dbx-surface)',
  color: 'var(--dbx-text-primary)',
  fontFamily: 'inherit',
  fontSize: 14,
  lineHeight: '20px',
  fontWeight: 600,
  letterSpacing: '-0.005em',
  cursor: 'pointer',
};

export function ConfirmDialog({
  title,
  body,
  confirm,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: React.ReactNode;
  /** The red button's label: "Delete", "Forget". */
  confirm: string;
  onConfirm: () => Promise<unknown> | void;
  onCancel: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    cancel.current?.focus();
  }, []);

  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="b-confirm-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 400,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        background: 'rgba(11, 19, 36, 0.55)',
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="b-confirm-title"
        aria-describedby="b-confirm-body"
        data-testid="b-confirm"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !busy) {
            e.preventDefault();
            onCancel();
            return;
          }
          if (e.key !== 'Tab') return;
          // Two buttons: Tab goes between them and stays inside.
          const reachable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled])'));
          if (reachable.length === 0) return;
          const edge = e.shiftKey ? reachable[0] : reachable[reachable.length - 1];
          if (document.activeElement !== edge) return;
          e.preventDefault();
          (e.shiftKey ? reachable[reachable.length - 1] : reachable[0]).focus();
        }}
        style={{
          width: '100%',
          maxWidth: 420,
          padding: '20px 22px 18px',
          borderRadius: 'var(--dbx-radius-lg)',
          background: 'var(--dbx-surface)',
          color: 'var(--dbx-text-primary)',
          boxShadow: '0 18px 48px rgba(0,0,0,0.25)',
        }}
      >
        <h2 id="b-confirm-title" style={{ margin: 0, fontSize: 18, lineHeight: '24px', fontWeight: 700, letterSpacing: '-0.02em' }}>
          {title}
        </h2>
        <div id="b-confirm-body" style={{ marginTop: 8, fontSize: 14, lineHeight: 1.5, color: 'var(--dbx-text-secondary)' }}>
          {body}
        </div>
        {error && (
          <div role="alert" style={{ marginTop: 10, fontSize: 13, color: 'var(--dbx-critical)' }}>
            {error}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
          <button ref={cancel} type="button" style={button} onClick={onCancel} disabled={busy} data-testid="b-confirm-cancel">
            Cancel
          </button>
          <button
            type="button"
            style={{ ...button, background: 'var(--dbx-critical-surface)', borderColor: 'transparent', color: 'var(--dbx-critical)', opacity: busy ? 0.6 : 1 }}
            onClick={() => void go()}
            disabled={busy}
            data-testid="b-confirm-ok"
          >
            {confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
