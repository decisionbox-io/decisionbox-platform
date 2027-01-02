'use client';

// A few short labels in one field: type one and press Enter or a comma, or
// paste a comma-separated list and it is split. Backspace in the empty box
// takes the last one back; each chip has its own remove button. What is
// still typed when the field loses focus is kept, so nobody loses an answer
// by clicking Continue straight after typing it.

import { useId, useState } from 'react';
import { IconX } from '@tabler/icons-react';

export function ChipsInput({
  label,
  hint,
  placeholder,
  value,
  onChange,
  disabled,
  testId,
}: {
  label: string;
  hint?: string;
  placeholder?: string;
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const id = useId();
  const [draft, setDraft] = useState('');

  const add = (raw: string) => {
    const seen = new Set(value.map((v) => v.toLowerCase()));
    const next = [...value];
    for (const part of raw.split(',')) {
      const v = part.trim();
      if (v && !seen.has(v.toLowerCase())) {
        seen.add(v.toLowerCase());
        next.push(v);
      }
    }
    if (next.length !== value.length) onChange(next);
    setDraft('');
  };

  return (
    <div>
      <label htmlFor={id} style={{ display: 'block', fontSize: 12.5, fontWeight: 700, marginBottom: 4 }}>
        {label}
      </label>
      {hint && <div style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', marginBottom: 6 }}>{hint}</div>}
      <div
        data-testid={testId}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          padding: '6px 8px',
          borderRadius: 'var(--dbx-radius)',
          border: '1px solid var(--dbx-border-default)',
          background: 'var(--dbx-surface)',
        }}
      >
        {value.map((v) => (
          <span
            key={v}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 4px 2px 9px',
              borderRadius: 'var(--dbx-radius-pill)',
              background: 'var(--dbx-surface-muted)',
              color: 'var(--dbx-text-primary)',
              fontSize: 12.5,
              fontWeight: 600,
            }}
          >
            {v}
            <button
              type="button"
              aria-label={`Remove ${v}`}
              disabled={disabled}
              onClick={() => onChange(value.filter((x) => x !== v))}
              style={{
                display: 'inline-flex',
                padding: 2,
                border: 'none',
                borderRadius: '50%',
                background: 'transparent',
                color: 'var(--dbx-text-tertiary)',
                cursor: 'pointer',
              }}
            >
              <IconX size={12} />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          disabled={disabled}
          placeholder={value.length === 0 ? placeholder : undefined}
          onChange={(e) => {
            const v = e.target.value;
            if (v.includes(',')) add(v);
            else setDraft(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add(draft);
            } else if (e.key === 'Backspace' && draft === '' && value.length > 0) {
              onChange(value.slice(0, -1));
            }
          }}
          onBlur={() => add(draft)}
          style={{
            flex: 1,
            minWidth: 120,
            padding: '4px 2px',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--dbx-text-primary)',
            fontSize: 14,
            fontFamily: 'inherit',
          }}
        />
      </div>
    </div>
  );
}

export default ChipsInput;
