'use client';

// useQuestionAssist is question help for one composer: the suggested
// questions shown on an empty box, and the dropdown while typing — matches,
// completions, and a "did you mean" correction as its first row (a line of
// its own would sit under the dropdown). Shared by the Ask page and the
// business view.
//
// After an answer from the data in plain Ask, the same suggestions call may
// carry one action: a bot offering to keep answering it (`action`). Only the
// business view shows it.
//
// Typing is answered instantly from the bank (your own past questions and
// the project's suggested ones, matched here); the fast model is asked only
// after a pause, and a request still on its way when the person types again
// is cancelled.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { askAssistApi, matchBank, type AssistAction, type AssistBank, type AssistItem } from '@/lib/ask-assist-api';

/** How long typing must pause before the model is asked. */
export const ASSIST_PAUSE_MS = 600;
/** The shortest draft the model is asked to complete. */
export const ASSIST_MIN_CHARS = 8;
const MAX_ITEMS = 6;

export interface QuestionAssist {
  /** Questions to start with (empty box), or to follow the last answer with. */
  suggestions: string[];
  /** A bot offering to keep answering the last question, or null. */
  action: AssistAction | null;
  /** The dropdown under the box while typing. */
  items: AssistItem[];
  /** The highlighted dropdown row, or -1. */
  highlight: number;
  /** The model is working on the draft. */
  thinking: boolean;
  /** Keyboard handling for the box: true when the key was the dropdown's. */
  onKeyDown: (e: React.KeyboardEvent) => boolean;
  /** Hide the dropdown and the hint until the draft changes. */
  dismiss: () => void;
  /** Put a question in the box and close the dropdown. */
  accept: (question: string) => void;
}

export function useQuestionAssist({
  projectId,
  sessionId,
  draft,
  setDraft,
  turnCount,
  busy,
  enabled = true,
}: {
  projectId: string;
  sessionId: string | null;
  draft: string;
  setDraft: (q: string) => void;
  /** The conversation's question count: suggestions follow each answer. */
  turnCount: number;
  /** A turn is in flight: nothing to suggest yet. */
  busy: boolean;
  enabled?: boolean;
}): QuestionAssist {
  const [bank, setBank] = useState<AssistBank>({ yours: [], suggested: [], terms: [] });
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [action, setAction] = useState<AssistAction | null>(null);
  // The model's answer, for the draft it answered: anything else is stale.
  const [result, setResult] = useState<{ draft: string; completions: string[]; didYouMean: string } | null>(null);
  const [pending, setPending] = useState('');
  const [picked, setPicked] = useState<{ draft: string; index: number }>({ draft: '', index: -1 });
  const [dismissed, setDismissed] = useState<string | null>(null);

  // The bank: once per project, and again as the person asks (their own
  // questions are part of it).
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    askAssistApi.bank(projectId).then((b) => {
      // An empty answer changes nothing: no re-render for it.
      if (live && (b.yours.length || b.suggested.length || b.terms.length)) setBank(b);
    }).catch(() => {});
    return () => { live = false; };
  }, [projectId, enabled, turnCount]);

  // Suggestions for an empty box: to start a chat, or to follow the last
  // answer. Fetched once per conversation state, not on every render.
  useEffect(() => {
    if (!enabled || busy) return;
    const ctrl = new AbortController();
    askAssistApi.suggest(projectId, turnCount > 0 ? sessionId : null, ctrl.signal)
      .then(({ questions: qs, action: offered }) => {
        setSuggestions((prev) => (qs.length === 0 && prev.length === 0 ? prev : qs));
        setAction(offered ?? null);
        // Suggested questions are also matched while typing.
        if (qs.length > 0) setBank((b) => ({ ...b, suggested: Array.from(new Set([...b.suggested, ...qs])) }));
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [projectId, sessionId, turnCount, busy, enabled]);

  // The model, after a pause in typing. A newer draft cancels the request.
  const instant = useMemo(() => (enabled ? matchBank(draft, bank) : []), [draft, bank, enabled]);
  const dismissedRef = useRef(dismissed);
  useEffect(() => {
    dismissedRef.current = dismissed;
  }, [dismissed]);
  useEffect(() => {
    const d = draft.trim();
    if (!enabled || busy || d.length < ASSIST_MIN_CHARS || dismissedRef.current === draft) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      setPending(d);
      askAssistApi.complete(projectId, d, sessionId, ctrl.signal)
        .then((c) => setResult({ draft: d, completions: c.completions ?? [], didYouMean: c.did_you_mean ?? '' }))
        .catch(() => {})
        .finally(() => setPending((p) => (p === d ? '' : p)));
    }, ASSIST_PAUSE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [draft, projectId, sessionId, busy, enabled]);

  const current = result && result.draft === draft.trim() ? result : null;
  const completions = useMemo(() => current?.completions ?? [], [current]);
  const didYouMean = current?.didYouMean ?? '';
  const thinking = pending !== '' && pending === draft.trim();
  const highlight = picked.draft === draft ? picked.index : -1;
  const setHighlight = (f: (h: number) => number) => setPicked({ draft, index: f(highlight) });

  const items = useMemo(() => {
    if (!draft.trim() || dismissed === draft) return [];
    const fix = didYouMean.trim();
    const out: AssistItem[] = fix ? [{ text: fix, source: 'correction' }] : [];
    for (const i of instant) {
      if (out.length >= MAX_ITEMS) break;
      if (i.text.toLowerCase() !== fix.toLowerCase()) out.push(i);
    }
    const seen = new Set(out.map((i) => i.text.toLowerCase()));
    for (const c of completions) {
      if (out.length >= MAX_ITEMS) break;
      if (seen.has(c.toLowerCase())) continue;
      seen.add(c.toLowerCase());
      out.push({ text: c, source: 'completion' });
    }
    return out;
  }, [instant, completions, didYouMean, draft, dismissed]);

  const accept = useCallback((text: string) => {
    setDraft(text);
    setDismissed(text);
  }, [setDraft]);

  const onKeyDown = useCallback((e: React.KeyboardEvent): boolean => {
    if (items.length === 0) return false;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setHighlight((h) => (h + 1) % items.length);
        return true;
      case 'ArrowUp':
        e.preventDefault();
        setHighlight((h) => (h <= 0 ? items.length - 1 : h - 1));
        return true;
      case 'Tab':
        e.preventDefault();
        accept(items[highlight >= 0 ? highlight : 0].text);
        return true;
      case 'Enter':
        // Enter sends what is in the box, unless a row was picked with the
        // arrows: then it takes that row into the box first.
        if (highlight < 0 || e.shiftKey) return false;
        e.preventDefault();
        accept(items[highlight].text);
        return true;
      case 'Escape':
        setDismissed(draft);
        return true;
    }
    return false;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, highlight, accept, draft]);

  return {
    suggestions: enabled ? suggestions : [],
    action: enabled ? action : null,
    items,
    highlight,
    thinking,
    onKeyDown,
    dismiss: () => setDismissed(draft),
    accept,
  };
}
