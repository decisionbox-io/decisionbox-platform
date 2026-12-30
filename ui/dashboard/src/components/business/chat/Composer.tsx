'use client';

// The one box to type a question in (Can, 21 Dec 2026: "more rounded like in
// ChatGPT"). A pill: + to attach on the left, the question in the middle,
// a round send button on the right. It grows upward with the question and
// keeps its rounded ends. Every chat in the business view uses it — a
// conversation, a bot's Chat, and the bar docked under every other screen
// (ChatDock) — so it looks and behaves the same everywhere.

import { useCallback, useEffect, useRef } from 'react';
import { IconArrowUp, IconPalette, IconPlus } from '@tabler/icons-react';
import { STYLE_REFERENCE_ACCEPT } from '@/components/ask/StyleReferenceButton';
import type { QuestionAssist } from '@/components/ask/useQuestionAssist';
import { AssistDropdown } from '@/components/ask/QuestionAssist';

/** Five lines of question, and then it scrolls. */
const COMPOSER_MAX_HEIGHT = 128;

const roundButton = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  width: 40,
  height: 40,
  border: 'none',
  borderRadius: '50%',
  background: 'transparent',
  color: 'var(--dbx-text-primary)',
  cursor: 'pointer',
} as const;

export default function Composer({
  value,
  onChange,
  onSubmit,
  disabled,
  placeholder,
  onStyleReference,
  styleBusy = false,
  onAttach,
  attachAccept,
  attachBusy = false,
  assist,
  ariaLabel = 'Ask a question',
  testId = 'b-chat-input',
  sendLabel = 'Ask',
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  disabled: boolean;
  placeholder: string;
  /** Absent where a style reference cannot be uploaded — see the call site. */
  onStyleReference?: (file: File) => void | Promise<void>;
  styleBusy?: boolean;
  /** Absent where files cannot be attached to this conversation. */
  onAttach?: (files: File[]) => void;
  attachAccept?: string;
  /** A file is still uploading: a question sent now would not see it. */
  attachBusy?: boolean;
  /** Question help: the dropdown while typing. */
  assist?: QuestionAssist;
  ariaLabel?: string;
  testId?: string;
  sendLabel?: string;
}) {
  const ready = !disabled && !attachBusy && value.trim().length > 0;
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const attachPicker = useRef<HTMLInputElement>(null);

  // Grows with the question, up to six lines, as the app's composer does —
  // and scrolls only once it is HELD at that ceiling. Below it the box is
  // exactly as tall as its own text, so a scrollbar there is not a scrollbar
  // a reader can use: it is a grey bar beside the send button, which is what
  // it was taken for.
  const fit = useCallback(() => {
    const el = area.current;
    if (!el) return;
    // Where the reader is in a long draft. Measuring moves them: `auto`
    // makes the box as tall as its text for an instant, which leaves
    // nothing to scroll and the browser clamps the offset to zero — so a
    // window nudged one pixel sent a six-line draft back to its first line.
    const at = el.scrollTop;
    // Measured with nothing in the way. A field that is already scrolling is
    // narrower than it is about to be by the width of its own scrollbar, so
    // the text wraps onto a line it does not need and the bar outlives the
    // question that put it there — on every browser that draws a real one.
    el.style.overflowY = 'hidden';
    el.style.height = 'auto';
    const needed = el.scrollHeight;
    el.style.height = `${Math.min(needed, COMPOSER_MAX_HEIGHT)}px`;
    el.style.overflowY = needed > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden';
    el.scrollTop = at;
  }, []);

  useEffect(() => {
    fit();
  }, [fit, value]);

  // The same question wraps onto more lines in a narrower box, and the height
  // measured for the wide one then falls short — which is how the scrollbar
  // appeared on a composer holding two lines. Width changes for reasons the
  // text never hears about: a pane opening beside the conversation, a window
  // pulled in, a phone turned.
  useEffect(() => {
    const el = area.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // Only a WIDTH change is news: `fit` sets the height, which is itself a
    // resize this would otherwise answer.
    let width: number | null = null;
    let frame = 0;
    const observer = new ResizeObserver((entries) => {
      // The observer's own measurement, which is fractional. `clientWidth`
      // is rounded, and a width that moves by less than a pixel still
      // rewraps the text: 591px of window down to 590px took this box from
      // 482.47 to 481.5, which `clientWidth` calls 482 both times.
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next === undefined || next === width) return;
      width = next;
      // On the next frame rather than inside the delivery. Resizing the
      // observed element from its own callback is what Chromium reports as
      // "ResizeObserver loop completed with undelivered notifications" — a
      // window error, which a deployment watching for those would collect
      // every time a reader pulls the window in.
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        fit();
      });
    });
    observer.observe(el);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [fit]);

  // And once more when the web font arrives. A reader who typed while it was
  // still loading has a draft measured in the fallback face, and the real one
  // wraps it differently without the text or the width changing — so nothing
  // else here would notice, and the last line would sit outside a box that no
  // longer scrolls.
  useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts) return;
    let live = true;
    const refit = () => {
      if (live) fit();
    };
    void fonts.ready.then(refit);
    // And after every load that follows, not just the first settling. A face
    // is fetched per subset, so a reader typing Turkish — ğ, ş, ı — pulls in
    // latin-ext mid-sentence, long after `ready` resolved, and rewraps the
    // draft in a face its height was never measured for.
    fonts.addEventListener('loadingdone', refit);
    return () => {
      live = false;
      fonts.removeEventListener('loadingdone', refit);
    };
  }, [fit]);

  return (
    <form onSubmit={onSubmit} style={{ position: 'relative', flexShrink: 0 }}>
      {assist && <AssistDropdown assist={assist} onPick={assist.accept} />}
      <div className="dbx-b-composer" data-testid="b-composer">
        {/* Files for the model to read in this conversation. Never
            indexed, and gone with the conversation — a different action
            from adding a knowledge source. */}
        {onAttach && (
          <>
            <input
              ref={attachPicker}
              type="file"
              multiple
              accept={attachAccept}
              data-testid="b-chat-attach-input"
              style={{ display: 'none' }}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = '';
                if (files.length > 0) onAttach(files);
              }}
            />
            <button
              type="button"
              onClick={() => attachPicker.current?.click()}
              disabled={disabled}
              title="Attach files to this conversation"
              aria-label="Attach files to this conversation"
              data-testid="b-chat-attach"
              style={roundButton}
            >
              <IconPlus size={20} />
            </button>
          </>
        )}
        <textarea
          ref={area}
          rows={1}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            // Enter also confirms a composition — Japanese, Chinese, Korean
            // and anything else typed through an input method — and
            // submitting there sends half a question.
            if (event.nativeEvent.isComposing) return;
            if (assist?.onKeyDown(event)) return;
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              if (ready) onSubmit(event);
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel}
          data-testid={testId}
          style={{
            display: 'block',
            flex: 1,
            minWidth: 0,
            minHeight: 40,
            resize: 'none',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--dbx-text-primary)',
            // 16px on purpose: a smaller font makes iOS zoom the page on
            // focus, and this view is read on phones too.
            fontSize: 16,
            lineHeight: '24px',
            fontFamily: 'inherit',
            padding: onAttach ? '8px 0' : '8px 0 8px 12px',
            maxHeight: COMPOSER_MAX_HEIGHT,
            // Until the effect above has measured anything — the server's
            // render, and the first paint after it.
            overflowY: 'hidden',
          }}
        />
        {/* A document for this conversation's reports to look like. Read
            for its colours, fonts and formatting and then discarded — never
            indexed, and nothing in it can be quoted back as an answer. */}
        {onStyleReference && (
          <>
            <input
              ref={picker}
              type="file"
              accept={STYLE_REFERENCE_ACCEPT}
              style={{ display: 'none' }}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                // Cleared so choosing the same file again still fires.
                event.currentTarget.value = '';
                if (file) void onStyleReference(file);
              }}
            />
            <button
              type="button"
              onClick={() => picker.current?.click()}
              disabled={styleBusy}
              title="Use a document as a style reference for reports"
              aria-label="Use a document as a style reference for reports"
              data-testid="b-chat-style-reference"
              style={{ ...roundButton, color: 'var(--dbx-text-secondary)', cursor: styleBusy ? 'progress' : 'pointer' }}
            >
              {styleBusy ? (
                <span
                  aria-hidden
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: '50%',
                    border: '2px solid var(--dbx-accent)',
                    borderTopColor: 'transparent',
                    animation: 'dbx-b-spin 700ms linear infinite',
                  }}
                />
              ) : (
                <IconPalette size={19} />
              )}
            </button>
          </>
        )}
        <button
          type="submit"
          disabled={!ready}
          aria-label={sendLabel}
          data-testid="b-chat-send"
          className="dbx-b-send"
          style={{ ...roundButton, cursor: ready ? 'pointer' : 'default' }}
        >
          <IconArrowUp size={20} stroke={2.2} />
        </button>
      </div>
    </form>
  );
}
