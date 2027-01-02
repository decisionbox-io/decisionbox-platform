'use client';

// One conversation (#519).
//
// Renders the enterprise Ask panel itself — Markdown answers, collapsible
// sources, tool-activity replay, inline charts, generated documents, and
// resume across a reload. There is deliberately no second chat
// implementation: that is the one in production, and a fork is what goes
// stale.
//
// `new` is a conversation that does not exist yet; the panel materialises it
// on the first send. `?q=` asks a question as soon as it opens (the home's ask
// bar), and `?seed_type=`/`?seed_id=` anchor it to a finding ("Ask about
// this") — the seed travels as the kind and the id, never as prose, because
// the server hydrates the grounding text itself.

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import BusinessChat from '@/components/business/chat/BusinessChat';
import { currentTabProject, useBusiness } from '@/components/business/BusinessProvider';
import { LoadingBlocks, NoProjectSelected } from '@/components/business/kit';
import { NEW_THREAD_ID, businessRoutes } from '@/lib/business/routes';
import { linkParamsSpent } from '@/lib/business/link-scope';

/** What a project switch spends: see `link-scope`. */
const SPENDABLE = ['q', 'p', 'seed_type', 'seed_id'];
import { isProjectId } from '@/lib/business/project-store';

import { displayHeadline, kindSingular } from '@/lib/business/finding';

/**
 * Whether the reader is still in the navigation a conversation was opened
 * under — `{conversation}:{nonce}`, which is what the panel is keyed by.
 *
 * Read off `window.location` on purpose: this is asked by a callback that can
 * fire after its screen has gone, and the live address is the only thing that
 * still knows where the reader is.
 */
function stillHere(navigation: string): boolean {
  if (typeof window === 'undefined') return false;
  const here = window.location.pathname.split('/').filter(Boolean).pop() ?? '';
  const n = new URLSearchParams(window.location.search).get('n') ?? '';
  return `${here}:${n}` === navigation;
}

export default function BusinessThreadPage() {
  return (
    <Suspense fallback={<LoadingBlocks rows={2} height={140} />}>
      <ThreadBody />
    </Suspense>
  );
}

function ThreadBody() {
  const reacts = useSearchParams();
  // The address, minus anything the reader has already left behind: a
  // question, the project it was typed in and the finding a chat is
  // anchored to are all spent the moment they pick another project, and
  // neither copy of the address can say so in time (see `link-scope`).
  // Only those three: the nonce identifies the chat the reader is in and
  // is nobody's to spend.
  const spent = linkParamsSpent(reacts.toString());
  const params = useMemo(() => {
    if (!spent) return reacts;
    const rest = new URLSearchParams(reacts.toString());
    for (const name of SPENDABLE) rest.delete(name);
    return rest;
  }, [spent, reacts]);
  const pathname = usePathname();
  // WHICH CONVERSATION, read off the ADDRESS rather than the route.
  //
  // A new chat is given its own address with `history.replaceState` (see
  // `onSessionCreated`), which is the only way to change it without
  // remounting this screen and throwing away the answer that has just
  // arrived. What it does not change is Next's own route tree: that entry
  // still says `new`. So `useParams` reports `new` at an address naming a
  // conversation — and Back, after a sidebar navigation, came back to a
  // blank composer and started a second chat on the next question.
  // Measured, reproduced and fixed here: the address is the truth, and
  // `usePathname` follows a native history call where `useParams` does
  // not.
  const sessionId = pathname?.split('/').filter(Boolean).pop() ?? NEW_THREAD_ID;
  const router = useRouter();
  const { projectId, project, insights, recommendations, threads, reloadThreads, selectProject } =
    useBusiness();

  // A question asked from the home arrives in the URL, and is asked ONCE.
  //
  // Scoped to the NAVIGATION that supplied it — the conversation plus the
  // nonce — because the sidebar's New chat changes only the nonce and does
  // not remount this screen: holding the question in plain state meant the
  // next blank chat asked the previous one's question again.
  //
  // And taken out of the URL once a panel has actually been given it, so a
  // reload does not ask it a second time. Not before: with no project yet
  // there is no panel to hand it to, and the question would be gone by the
  // time the project list resolved one. Dropping `q` does not remount the
  // panel — its key is the project, the conversation and the nonce, none of
  // which changes.
  const fresh = sessionId === NEW_THREAD_ID;
  const nonce = params.get('n') ?? '';
  const navigation = `${sessionId}:${nonce}`;

  // WHICH CONVERSATION THIS MOUNT IS SHOWING.
  //
  // It changes when the READER navigates — to another conversation, or to
  // another blank chat, which changes only the nonce. It must NOT change
  // when this screen rewrites the address itself: a blank chat that has just
  // been given its own URL is the same conversation the reader is reading,
  // and remounting the panel there throws away the answer that is arriving.
  // `mount.id` is therefore what the panel is keyed by, and it is bumped by
  // a reader's navigation only.
  //
  // Measured, and the measurement corrected one: marking the panel's DOM
  // node, asking a real question and reading the mark back shows the node
  // does NOT survive a `router.replace` to a different `[sessionId]` —
  // Next remounts the screen on it. So the address this screen writes for
  // itself is written with `history.replaceState` instead (see
  // `onSessionCreated`), which changes no route, and `mount.id` is what
  // keys the panel through everything else.
  //
  // `question`, `seed` and `project` ride along for the same reason the
  // identity does: a question from the home's ask bar, and the finding an
  // "Ask about this" was opened on, belong to the navigation that carried
  // them and to the project they were typed in — and the sidebar's New
  // chat does not remount this screen.
  const [written, setWritten] = useState<string | null>(null);
  // Whether THIS mount is still on screen. A first answer can arrive after
  // the reader has left the chat and come Back to it: the address and the
  // project match again, so every other check passes, and the old panel's
  // callback rewrote the address under the new one — discarding the draft
  // the reader had typed since. Being the right address is not the same as
  // being the screen that asked.
  const living = useRef(true);
  useEffect(() => {
    living.current = true;
    return () => {
      living.current = false;
    };
  }, []);
  const [mount, setMount] = useState(() => ({
    id: 0,
    navigation,
    fresh,
    question: params.get('q') ?? undefined,
    seedType: params.get('seed_type'),
    seedId: params.get('seed_id'),
    project: projectId,
  }));
  if (mount.navigation !== navigation) {
    if (written === navigation) {
      // The address this screen wrote: same conversation, new address.
      //
      // Spent once it has been honoured. Left standing, it answered for
      // the SAME address arrived at later by Back — New question and then
      // Back read as "this screen rewrote its own URL again", so the
      // conversation never opened, the composer stayed blank and the next
      // question started a second session.
      setWritten(null);
      setMount({ ...mount, navigation });
    } else {
      setMount({
        id: mount.id + 1,
        navigation,
        fresh,
        // A navigation, so React's copy is the one that has moved.
        question: params.get('q') ?? undefined,
        seedType: params.get('seed_type'),
        seedId: params.get('seed_id'),
        project: projectId,
      });
    }
  } else if (mount.project === null && projectId) {
    // The project arrived after this screen did — on a single-project
    // deployment it is resolved from the list rather than a cookie. The
    // question was typed for it.
    setMount({ ...mount, project: projectId });
  }
  const startedFresh = mount.fresh;

  // The project the question was typed in, when the link says — and a link
  // that names another project OPENS it, the way a search link does. A
  // colleague's question is the question they asked, in the project they
  // asked it about; answering it against whatever this reader happens to
  // have open answers a different question with the same words, and
  // dropping it leaves them a blank chat and no idea why.
  //
  // A malformed id names nothing and is ignored rather than honoured.
  const named = params.get('p');
  const askedFor = isProjectId(named) ? named : null;
  useEffect(() => {
    if (!askedFor || askedFor === projectId) return;
    selectProject(askedFor);
  }, [askedFor, projectId, selectProject]);
  // Judged only once there IS a project: on a deployment with no cookie the
  // active one is resolved from the project list a moment after this screen
  // arrives, and discarding the question before then loses it for the
  // project it actually named.
  //
  // The reader moving on is what ends a link's claim: the switcher takes
  // `q` and `p` out of the address when they pick another project, so the
  // question cannot follow them there.
  const questionIsOurs = !askedFor || !projectId || askedFor === projectId;
  const questionInUrl = params.get('q');
  const handedOver = Boolean(projectId && mount.project === projectId && mount.question);
  useEffect(() => {
    // A spent address that ARRIVES is tidied, not merely ignored: the
    // reader switched project while this navigation was in flight, so
    // the question is nobody's to ask — but left in the address, a
    // reload would read it as a fresh link, switch back to the project
    // it names and ask it there.
    if (spent && pathname) {
      const rest = new URLSearchParams(reacts.toString());
      let changed = false;
      for (const name of SPENDABLE) {
        if (rest.has(name)) {
          rest.delete(name);
          changed = true;
        }
      }
      if (changed) {
        // The LIVE path. The switcher has already taken the reader off
        // this conversation — its address belongs to the project they
        // left — and tidying against React's copy navigated them
        // straight back onto it.
        const here = window.location.pathname;
        const query = rest.toString();
        router.replace(query ? `${here}?${query}` : here);
        return;
      }
    }
    // Taken out of the address once it has been handed over.
    if (!questionInUrl || !pathname) return;
    // Nothing is stripped while the project is still unknown.
    if (!projectId) return;
    // Nor while the project the link named is still opening: stripping the
    // question here is what left the reader a blank chat — the screen
    // remounts in that project a moment later and reads the address again.
    if (askedFor && askedFor !== projectId) return;
    if (!handedOver) return;
    const rest = new URLSearchParams(params.toString());
    rest.delete('q');
    // `p` goes with the question — unless the seed is still here. A
    // seeded chat that has not yet become a session is still anchored to
    // a finding in ONE project, and a reload after another tab moved the
    // shared cookie would claim that anchor while asking somewhere else.
    if (!rest.has('seed_id') && !rest.has('seed_type')) rest.delete('p');
    const query = rest.toString();
    const here = window.location.pathname;
    const to = query ? `${here}?${query}` : here;
    // By hand FIRST. `router.replace` is a transition, and the question
    // has already been handed to the panel — which has already sent it.
    // A reload in the window before that navigation commits reads the
    // same `q` and asks the model a second time, which the reader pays
    // for twice. The native write removes it at once and remounts
    // nothing; the router call that follows is what tells React.
    window.history.replaceState(null, '', to);
    router.replace(to);
  }, [spent, reacts, questionInUrl, askedFor, handedOver, projectId, pathname, params, router]);

  if (!projectId) {
    return <NoProjectSelected>Pick a project from the sidebar to ask about it.</NoProjectSelected>;
  }

  // And nothing is MOUNTED before then either. Holding only the question
  // back was not enough: the panel itself asks for suggestions and for
  // earlier conversations about its seed the moment it exists, so a Back
  // into a seeded chat in the project the reader had left sent both
  // requests to the project they were in — and then again to the right
  // one.
  if (askedFor && askedFor !== projectId) {
    return <LoadingBlocks rows={2} height={140} />;
  }

  // The finding this chat is anchored to, read the way the question is:
  // from the address on a mount, from React's copy once a navigation
  // moves it. The switcher strips a spent seed the moment the reader
  // opens another project, and a remount that read React's copy carried
  // the old project's finding into the new one — where the server drops
  // it and answers ungrounded.
  const seedType = mount.seedType;
  const seedId = mount.seedId;
  // The seed chip wants the finding's headline. It is read off the set the
  // shell already holds rather than fetched — and falls back to the kind,
  // because the seed itself is the kind and the id: the server hydrates the
  // grounding text from the id, so a missing title costs a label and nothing
  // more.
  const seedKind: 'insight' | 'recommendation' | null =
    seedType === 'insight' || seedType === 'recommendation' ? seedType : null;
  const seeded = seedKind && seedId ? (seedKind === 'insight' ? insights : recommendations)
    .findings.find((f) => f.id === seedId) : null;
  const seed =
    seedKind && seedId
      ? { type: seedKind, id: seedId, title: seeded ? displayHeadline(seeded) : kindSingular(seedKind) }
      : undefined;

  // Asked once, for the navigation that carried it and the project it was
  // typed in — never re-sent to a project the reader switched to afterwards.
  const initialQuestion =
    questionIsOurs && mount.project === projectId ? mount.question : undefined;

  // What the server called this conversation, and when it began. The list
  // the shell already holds carries both — a conversation is named after
  // its first question — so the panel can say which one this is without a
  // request of its own. A blank chat has neither yet.
  const row = startedFresh ? undefined : (threads ?? []).find((t) => t.id === sessionId);

  return (
    <div
      data-testid="b-thread"
      style={{
        // The conversation OWNS the screen: the transcript scrolls and the
        // composer stays at the bottom of it, which is what a chat does on
        // any width.
        //
        // The card and the composer are BusinessChat's own (the card holds
        // the conversation, the composer sits under it); this is the space
        // they are given: the viewport, less the padding the shell's main
        // area puts around it, and nothing else.
        // The viewport, less the reading area's own top and bottom space.
        height: 'calc(100vh - 84px - var(--dbx-b-topbar-h, 0px) - var(--dbx-b-banner-h, 0px))',
        minHeight: 420,
        margin: '0 auto',
        width: '100%',
        maxWidth: 'var(--dbx-content-max-width)',
      }}
    >
      <BusinessChat
        // Keyed on the navigation, not on the address. A new chat that
        // materialises rewrites the URL to its own conversation, and keying
        // on `sessionId` would remount the conversation the reader is in the
        // middle of. The nonce is what makes a second New chat a second
        // conversation; the project is in the key because a conversation
        // belongs to one.
        key={`${projectId}:${mount.id}`}
        projectId={projectId}
        projectName={project?.name}
        title={row?.title}
        startedAt={row?.created_at}
        sessionId={startedFresh ? undefined : sessionId}
        initialQuestion={initialQuestion}
        seed={seed}
        fresh={startedFresh}
        // The sidebar's recents and the Chats screen are the list; they
        // hear about a conversation when it is created and again when it
        // answers, or a follow-up leaves them a turn behind.
        onTurnComplete={reloadThreads}
        onSessionCreated={(created) => {
          // The sidebar and the Chats screen hold the list, so they hear
          // about a conversation the moment it exists — and the address
          // becomes the conversation's own, so a reload reopens it and
          // resumes a turn still running in it.
          reloadThreads();
          // The address becomes the conversation's own, so a reload reopens
          // it and resumes a turn still running in it. Also after a chat the
          // reader opened by link could not be read and their question
          // started a new one — the old address would reload into the error.
          if (created === sessionId) return;
          // Only while the reader is still in the chat that asked, in the
          // project it asked about. A first answer can land after they have
          // opened another conversation, moved to another screen or switched
          // projects, and rewriting the address then drags them out of what
          // they are reading — and discards anything they had typed.
          //
          // Neither read is of React: leaving /b/threads unmounts this
          // screen, and switching projects remounts it, so nothing inside it
          // is still being told where the reader is. The project is this
          // TAB's — the cookie is shared, and a colleague's other tab
          // switching project is not this conversation moving.
          if (!living.current) return;
          if (!stillHere(navigation)) return;
          if (currentTabProject() !== projectId) return;
          // The nonce rides along, because it is part of the address this
          // screen compares against; and `written` is what tells the render
          // below that this change is its own and not a navigation.
          const address = `${created}:${nonce}`;
          setWritten(address);
          // By hand, not through the router. `router.replace` to a
          // different `[sessionId]` is a navigation, and Next remounts the
          // screen on it — measured: the panel's DOM node does not survive
          // (`remount-probe`). The conversation on screen would be thrown
          // away and refetched the instant it answered: a flash at best, a
          // lost answer if that read failed, and the live proposal cards
          // gone either way. `history.replaceState` is the app router's own
          // answer to "change the address, stay where you are" — `usePathname`
          // and `useSearchParams` follow it, so Back still works and a
          // reload opens the conversation.
          // With the project it belongs to. The project cookie is shared
          // across tabs, so a colleague — or this reader in another tab —
          // switching project means a reload of this conversation would
          // otherwise ask the WRONG project for it and be told it does
          // not exist.
          const query = new URLSearchParams();
          if (nonce) query.set('n', nonce);
          query.set('p', projectId);
          window.history.replaceState(
            null,
            '',
            `${businessRoutes.thread(created)}?${query.toString()}`,
          );
        }}
      />
    </div>
  );
}
