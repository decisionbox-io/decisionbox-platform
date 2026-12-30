'use client';

// The chat bar docked under every screen (Can, 21 Dec 2026: "a chat bar just
// like in ChatGPT … on top of everything, even when scroll"). It is the same
// Composer a conversation uses. What it asks about depends on the screen:
//
//   any screen       "Ask about <project>", which opens a new Chat;
//   a finding        "Ask about this insight", with that finding's suggested
//                    questions, which opens a Chat anchored to the finding;
//   a bot            "Ask <bot> a question", which opens the bot's Chat.
//
// A screen says which with `useChatDock`. A screen that is itself a
// conversation (Chat, a bot's Chat tab) hides the dock and shows its own
// Composer in the same place.
//
// The bar has no panel of its own (Can, 22 Dec 2026): the page shows
// through around the box. Files picked with its + go to the chat the bar
// would open, with what was typed, and that chat uploads them with its own
// attachments (`useDockHandoff`); nothing is sent until the reader sends it.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';
import { IconBulb, IconChevronUp, IconStar } from '@tabler/icons-react';
import Composer from '@/components/business/chat/Composer';
import { QuestionPills } from '@/components/business/chat/QuestionPills';
import { useAttachments } from '@/components/ask/useAttachments';
import { useBusiness } from '@/components/business/BusinessProvider';
import { businessRoutes } from '@/lib/business/routes';
import type { FindingKind } from '@/lib/business/finding';

export interface ChatDockConfig {
  placeholder: string;
  /** Where a question goes. */
  onAsk: (question: string) => void;
  /** Questions to start from: picking one fills the box, to edit or send. */
  suggestions?: string[];
  /** Opens the chat a question here goes to, with nothing asked: where
   *  files picked in the bar are taken. Without it the bar offers no +. */
  openChat?: () => void;
  /** The finding a question here is about, named above the box. */
  about?: { kind: FindingKind; title: string };
}

/** Files picked in the bar, on their way to the chat it opened. */
export interface DockHandoff {
  projectId: string;
  files: File[];
  draft: string;
  at: number;
}

type DockSetting = ChatDockConfig | 'hidden' | null;

const DockContext = createContext<(setting: DockSetting) => void>(() => undefined);
interface HandoffBox {
  give: (handoff: DockHandoff) => void;
  take: () => DockHandoff | null;
}
const HandoffContext = createContext<HandoffBox | null>(null);

/**
 * For a chat: takes the files the bar handed to it, once. Only for the
 * project they were picked in, and only fresh — files picked by a reader
 * who then went somewhere else are not attached to the next chat they open.
 */
export function useDockHandoff(projectId: string): () => DockHandoff | null {
  const box = useContext(HandoffContext);
  return useCallback(() => {
    const handoff = box?.take() ?? null;
    return handoff && handoff.projectId === projectId && Date.now() - handoff.at < 60_000 ? handoff : null;
  }, [box, projectId]);
}

/**
 * Sets what the docked bar asks about while this screen is open: a config,
 * 'hidden' for a screen with its own Composer, or null for the project
 * default. Changes to `onAsk` or `openChat` alone do not re-render the bar.
 */
export function useChatDock(setting: DockSetting): void {
  const set = useContext(DockContext);
  const config = setting && setting !== 'hidden' ? setting : null;
  const ask = useRef<((q: string) => void) | null>(null);
  ask.current = config?.onAsk ?? null;
  const openChat = useRef<(() => void) | null>(null);
  openChat.current = config?.openChat ?? null;
  const placeholder = config?.placeholder ?? null;
  const suggestions = config?.suggestions;
  const about = config?.about;
  const canOpen = Boolean(config?.openChat);
  const key =
    setting === 'hidden'
      ? 'hidden'
      : setting === null
        ? ''
        : JSON.stringify([placeholder, suggestions ?? [], about ?? null, canOpen]);
  useEffect(() => {
    if (setting === 'hidden') set('hidden');
    else if (setting === null) set(null);
    else
      set({
        placeholder: placeholder ?? '',
        suggestions,
        about,
        onAsk: (q) => ask.current?.(q),
        openChat: canOpen ? () => openChat.current?.() : undefined,
      });
    return () => set(null);
    // `key` stands for the setting's content; the setting object itself is
    // new on every render, and its callbacks are read through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, set]);
}

/** Holds what the current screen asked for; the shell renders the dock. */
export function ChatDockProvider({ children }: { children: ReactNode }) {
  const [setting, setSetting] = useState<DockSetting>(null);
  const set = useCallback((next: DockSetting) => setSetting(next), []);
  const held = useRef<DockHandoff | null>(null);
  const handoff = useMemo<HandoffBox>(
    () => ({
      give: (next) => {
        held.current = next;
      },
      take: () => {
        const taken = held.current;
        held.current = null;
        return taken;
      },
    }),
    [],
  );
  return (
    <DockContext.Provider value={set}>
      <HandoffContext.Provider value={handoff}>
        <DockSettingContext.Provider value={setting}>{children}</DockSettingContext.Provider>
      </HandoffContext.Provider>
    </DockContext.Provider>
  );
}

const DockSettingContext = createContext<DockSetting>(null);

/** Screens that never show the dock: a conversation shows its own box, and
 *  settings and the profile are not about the project's data. */
function dockless(pathname: string): boolean {
  return (
    pathname === businessRoutes.threads ||
    pathname.startsWith(`${businessRoutes.threads}/`) ||
    pathname.startsWith(businessRoutes.settings) ||
    pathname.startsWith(businessRoutes.newProject) ||
    pathname.startsWith(businessRoutes.profile) ||
    pathname === businessRoutes.newBot ||
    pathname.startsWith(`${businessRoutes.home}/needs-full-view`)
  );
}

export default function ChatDock({ pathname }: { pathname: string }) {
  const setting = useContext(DockSettingContext);
  const { projectId, project } = useBusiness();
  const router = useRouter();
  const handoff = useContext(HandoffContext);
  const [value, setValue] = useState('');
  const [open, setOpen] = useState(false);

  const config: ChatDockConfig | null = useMemo(() => {
    if (setting === 'hidden') return null;
    if (setting) return setting;
    if (!projectId) return null;
    return {
      placeholder: project?.name ? `Ask about ${project.name}` : 'Ask a question',
      onAsk: (q: string) => router.push(businessRoutes.askQuestion(q, projectId)),
      openChat: () => router.push(businessRoutes.newChatIn(projectId)),
    };
  }, [setting, projectId, project?.name, router]);

  // Whether this project takes files in a chat, and which: the chat's own
  // hook, with no conversation, reads only that.
  const attachments = useAttachments({ projectId: projectId ?? '', sessionId: null, enabled: Boolean(projectId), onSessionStarted: noop });

  // A new screen starts with an empty box and the questions folded away.
  const [shownFor, setShownFor] = useState(pathname);
  if (shownFor !== pathname) {
    setShownFor(pathname);
    setValue('');
    setOpen(false);
  }

  if (!config || dockless(pathname)) return null;
  const suggestions = config.suggestions ?? [];
  const openChat = config.openChat;
  const AboutIcon = config.about?.kind === 'recommendation' ? IconStar : IconBulb;

  return (
    <div className="dbx-b-dock" data-testid="b-dock">
      <div className="dbx-b-dock-inner">
        {suggestions.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            {open && (
              <QuestionPills
                questions={suggestions}
                testId="b-dock-suggestions"
                itemTestId="b-dock-suggestion"
                style={{ marginBottom: 10 }}
                onPick={(q) => {
                  setValue(q);
                  setOpen(false);
                }}
              />
            )}
            {/* A pill of its own: the page scrolls behind the bar, and bare
                words over it are lost. */}
            <button
              type="button"
              aria-expanded={open}
              data-testid="b-dock-suggestions-toggle"
              onClick={() => setOpen((v) => !v)}
              className="dbx-b-pill"
              style={{ alignItems: 'center', gap: 6, padding: '4px 12px', fontSize: 13, fontWeight: 500 }}
            >
              <IconChevronUp size={15} style={{ transform: open ? 'rotate(180deg)' : undefined }} />
              Suggested questions
            </button>
          </div>
        )}
        {config.about && (
          <div className="dbx-b-dock-about" data-testid="b-dock-about">
            <AboutIcon size={15} aria-hidden style={{ flexShrink: 0, color: 'var(--dbx-icon-accent)' }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              Asking about: <strong style={{ fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{config.about.title}</strong>
            </span>
          </div>
        )}
        <Composer
          value={value}
          onChange={setValue}
          onSubmit={(event) => {
            event.preventDefault();
            const q = value.trim();
            if (!q) return;
            setValue('');
            config.onAsk(q);
          }}
          disabled={false}
          onAttach={
            openChat && projectId && attachments.available
              ? (files) => {
                  handoff?.give({ projectId, files, draft: value, at: Date.now() });
                  // Gone from here: a bot's tabs share one address, so the
                  // bar would otherwise still hold it on the way back.
                  setValue('');
                  openChat();
                }
              : undefined
          }
          attachAccept={attachments.config?.accept_extensions.join(',')}
          placeholder={config.placeholder}
          ariaLabel={config.placeholder}
          testId="b-dock-input"
          sendLabel="Send"
        />
      </div>
    </div>
  );
}

function noop(): void {}
