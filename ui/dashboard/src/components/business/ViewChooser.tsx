'use client';

// "Which of these two is yours?" — asked once, on the way in (#519).
//
// The business view is a second UI for a different reader, and until now the
// only way to find out it existed was to open the user menu and notice a line
// about it. A reader who wants what a project FOUND was landing in the view
// built for whoever set the project up, which is the opposite of the point.
//
// So the full dashboard asks, once, before it has been answered. Not a
// marketing interruption: two choices, what each one is for, and the fact
// that it is one click to change. Can's call, and the right one — the
// preference already exists and costs nothing to set; what was missing was
// anybody being told.
//
// ASKED ONCE, AND ONLY ONCE. The cookie now records `full` as a value rather
// than being expired, so "no cookie" means "never chosen" and not "chose the
// dashboard" — see `lib/business/view-mode.ts`. Every way out of this dialog
// submits an answer, including Escape and a click on the backdrop, because a
// dialog that can be dismissed without answering is a dialog that comes back
// tomorrow.

import { useEffect, useRef } from 'react';
import { useParams } from 'next/navigation';
import { IconArrowRight } from '@tabler/icons-react';
import { BUSINESS_MODE } from '@/lib/business/view-mode';
import { BUSINESS_ROOT } from '@/lib/business/routes';
import { isProjectId } from '@/lib/business/project-store';

export default function ViewChooser({ onAnswered }: { onAnswered: () => void }) {
  // The project being read, so choosing the business view opens on it rather
  // than on whatever was last active — the same thing the user menu's own
  // switch carries.
  const params = useParams<{ id?: string }>();
  const projectId = isProjectId(params?.id) ? params!.id! : null;

  const dialog = useRef<HTMLDivElement>(null);
  const stay = useRef<HTMLFormElement>(null);
  const first = useRef<HTMLButtonElement>(null);

  // Focus goes into the dialog, not left behind on the page under it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => first.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const saving = useRef(false);

  /**
   * "Stay here" — recorded WITHOUT reloading the page.
   *
   * The obvious shape is the plain form POST the other option uses, and it
   * is wrong for this one: the 303 comes back to the same address, so the
   * page is mounted again and does whatever it does on arrival a second
   * time. On `/projects/{id}/search?q=…` that is a second embedding and a
   * second history entry for a question nobody asked twice; it also loses
   * any `#fragment`, which never reaches the server at all.
   *
   * So the answer is posted in place and the dialog simply goes. The form
   * is still a real form with a real action: without JavaScript, and if the
   * request fails, it submits the ordinary way — which is also why `to` is
   * filled in here rather than during render, where there is no `location`
   * and a value the server could not produce would be a hydration error.
   */
  const stayHere = (event: React.FormEvent<HTMLFormElement>) => {
    const form = event.currentTarget;
    const field = form.elements.namedItem('to');
    if (field instanceof HTMLInputElement) {
      field.value = `${window.location.pathname}${window.location.search}`;
    }
    event.preventDefault();
    if (saving.current) return;
    saving.current = true;
    fetch(form.action, {
      method: 'POST',
      body: new FormData(form),
      credentials: 'same-origin',
      // Not followed: the redirect's only job is to land somewhere, and we
      // are already there. The browser still applies the Set-Cookie.
      redirect: 'manual',
    })
      .then((response) => {
        if (response.type === 'opaqueredirect' || response.ok) {
          onAnswered();
          return;
        }
        throw new Error(`view-mode: ${response.status}`);
      })
      .catch(() => {
        // `submit()` does not fire this handler again.
        saving.current = false;
        form.submit();
      });
  };

  return (
    <div
      // Not `position: fixed` on a child of the scrolling page: this is the
      // whole viewport, above everything, and the page under it does not
      // move while it is open.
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
      data-testid="view-chooser-backdrop"
      onMouseDown={(event) => {
        // The backdrop ANSWERS — it does not dismiss. See the file header.
        if (event.target === event.currentTarget) stay.current?.requestSubmit();
      }}
    >
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="view-chooser-title"
        data-testid="view-chooser"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            stay.current?.requestSubmit();
            return;
          }
          if (event.key !== 'Tab') return;
          // Kept inside while it is modal: saying `aria-modal` and then
          // letting Tab walk out behind the backdrop is the worst of both.
          const reachable = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null);
          if (reachable.length === 0) return;
          const edge = event.shiftKey ? reachable[0] : reachable[reachable.length - 1];
          if (document.activeElement !== edge) return;
          event.preventDefault();
          (event.shiftKey ? reachable[reachable.length - 1] : reachable[0]).focus();
        }}
        style={{
          width: '100%',
          maxWidth: 620,
          maxHeight: '100%',
          overflowY: 'auto',
          padding: '26px 26px 22px',
          borderRadius: 6,
          border: '1px solid var(--db-border-default, #E4E8EF)',
          background: 'var(--db-bg-white, #FFFFFF)',
        }}
      >
        <h2
          id="view-chooser-title"
          style={{
            margin: 0,
            fontSize: 21,
            letterSpacing: '-0.5px',
            color: 'var(--db-text-primary, #0B1324)',
          }}
        >
          How would you like to use DecisionBox?
        </h2>
        <p
          style={{
            margin: '8px 0 20px',
            fontSize: 14,
            lineHeight: 1.55,
            color: 'var(--db-text-secondary, #475467)',
          }}
        >
          There are two ways in, and you can change this at any time from the bottom of the
          sidebar.
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form method="post" action="/view-mode" style={{ margin: 0 }}>
            <input type="hidden" name="mode" value={BUSINESS_MODE} />
            <input type="hidden" name="to" value={BUSINESS_ROOT} />
            {projectId ? <input type="hidden" name="project" value={projectId} /> : null}
            <Option
              buttonRef={first}
              testId="view-chooser-business"
              title="Business view"
              body="What your data found and what to do about it: insights, recommendations, summaries, saved lists, and questions in plain language. Read-only: nothing in it configures a project."
              action="Use the business view"
              accent
            />
          </form>

          <form
            method="post"
            action="/view-mode"
            ref={stay}
            onSubmit={stayHere}
            style={{ margin: 0 }}
          >
            <input type="hidden" name="mode" value="full" />
            {/* Back to the page they are already on, so answering does not
                move them — see `landHere`. */}
            <input type="hidden" name="to" defaultValue="/" />
            <Option
              testId="view-chooser-full"
              title="Full dashboard"
              body="The technical view: data sources, playbooks, learning sessions and schedules, the schema, roles and governance, fine-tuning. Everything a project is set up with, as well as everything above."
              action="Stay in the full dashboard"
            />
          </form>
        </div>
      </div>
    </div>
  );
}

function Option({
  title,
  body,
  action,
  testId,
  accent = false,
  buttonRef,
}: {
  title: string;
  body: string;
  action: string;
  testId: string;
  accent?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="submit"
      data-testid={testId}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 14,
        width: '100%',
        padding: '16px 18px',
        borderRadius: 6,
        border: `1px solid ${accent ? 'var(--db-text-link, #185FA5)' : 'var(--db-border-default, #E4E8EF)'}`,
        background: accent ? 'var(--db-blue-bg, #E6F1FB)' : 'var(--db-bg-white, #FFFFFF)',
        color: 'var(--db-text-primary, #0B1324)',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
      }}
    >
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 15.5, fontWeight: 600, marginBottom: 4 }}>
          {title}
        </span>
        <span
          style={{
            display: 'block',
            fontSize: 13.5,
            lineHeight: 1.55,
            color: 'var(--db-text-secondary, #475467)',
          }}
        >
          {body}
        </span>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            marginTop: 10,
            fontSize: 13.5,
            fontWeight: 600,
            color: accent ? 'var(--db-text-link, #185FA5)' : 'var(--db-text-primary, #0B1324)',
          }}
        >
          {action}
          <IconArrowRight size={15} />
        </span>
      </span>
    </button>
  );
}
