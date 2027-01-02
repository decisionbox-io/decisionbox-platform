/**
 * @jest-environment jsdom
 */
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import PackGenStatusPanel from '@/components/projects/PackGenStatusPanel';
import { api } from '@/lib/api';
import { packGenApi, PROJECT_STATE_PACK_GENERATION_DONE } from '@/lib/packgen-api';

// Draft review re-reads the pack from three places, and two of them can be in
// flight at once: a regeneration spends many seconds in an LLM call and the
// risk editor stays live throughout it. So the responses can land out of
// order, and the OLDER one wins by arriving second.
//
// That is not merely a stale display. The risk editor seeds each area's entry
// from the pack it was handed, and an entry applies whole — so the reviewer's
// next mapping-only change would send the stale override with it and silently
// undo a save the server had already accepted. Every request involved reports
// success.

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('@/components/SchemaIndexPanel', () => ({
  SchemaIndexPanel: () => <div>SchemaIndexPanel</div>,
}));
jest.mock('@/lib/api', () => ({
  api: {
    getDomainPack: jest.fn(),
    listDomainPacks: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock('@/lib/packgen-api', () => {
  const actual = jest.requireActual('@/lib/packgen-api');
  return {
    ...actual,
    packGenApi: {
      getProject: jest.fn(),
      setRiskConfig: jest.fn(),
      accept: jest.fn(),
      regenerateSection: jest.fn().mockResolvedValue({ pack_slug: 'acme', section: 'metadata', attempts: 1 }),
      cancel: jest.fn(),
      generate: jest.fn(),
    },
  };
});

const packWith = (weight: number | undefined) => ({
  id: 'pk1',
  slug: 'acme',
  name: 'Acme',
  description: 'A marketplace.',
  version: '0.1.0',
  author: 'Acme',
  source_url: '',
  is_published: false,
  categories: [{ id: 'buyers', name: 'Buyers', description: 'End consumers.' }],
  risk_taxonomy: [{ id: 'revenue_leak', label: 'Revenue leakage', weight: 2.5 }],
  prompts: { base: { base_context: 'c', exploration: 'e', recommendations: 'r' }, categories: {} },
  analysis_areas: {
    base: [{
      id: 'conversion', name: 'Conversion funnel', description: 'The funnel.',
      keywords: ['funnel'], priority: 1, risk_categories: ['revenue_leak'],
      ...(weight === undefined ? {} : { severity_weight: weight }),
      prompt: 'p',
    }],
    categories: {},
  },
  profile_schema: { base: {}, categories: {} },
  created_at: '',
  updated_at: '',
});

const project = {
  id: 'p1',
  name: 'Acme',
  domain: 'acme',
  state: PROJECT_STATE_PACK_GENERATION_DONE,
  generate_pack: { enabled: true, pack_name: 'Acme', pack_slug: 'acme' },
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// queueReads drives api.getDomainPack from an explicit list, in order.
//
// Not chained mockResolvedValueOnce / mockReturnValueOnce: a once-queue is an
// implementation, so it survives `jest.clearAllMocks()` and can carry an unused
// entry into the next test — and once exhausted the mock returns `undefined`,
// which `await` resolves instantly. A read meant to stay open then completes
// on its own and the test asserts the opposite of what it claims. This throws
// on an unexpected call instead of inventing an answer.
function queueReads(...values: unknown[]) {
  const queue = [...values];
  (api.getDomainPack as jest.Mock).mockImplementation(() => {
    if (queue.length === 0) throw new Error('getDomainPack called more times than the test queued');
    const next = queue.shift();
    return next instanceof Promise ? next : Promise.resolve(next);
  });
}

// queueRegenerations drives packGenApi.regenerateSection from an explicit
// list, for the same reason queueReads exists.
function queueRegenerations(...promises: Array<Promise<unknown>>) {
  const queue = [...promises];
  (packGenApi.regenerateSection as jest.Mock).mockImplementation(() => {
    if (queue.length === 0) throw new Error('regenerateSection called more times than the test queued');
    return queue.shift();
  });
}

beforeEach(() => jest.clearAllMocks());

describe('a pack read that resolves after a newer one', () => {
  it('does not let an older read replace a newer one', async () => {
    const stale = deferred<unknown>();
    queueReads(
      // The panel's own load when the screen opens: no override yet.
      packWith(undefined),
      // A metadata regeneration's read, held open...
      stale.promise,
      // ...and a second regeneration's, which resolves first and carries the
      // newer document.
      packWith(2),
    );

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    // Two regenerations, started one after the other. Each re-reads the pack
    // when it finishes, and nothing makes them finish in the order they
    // started.
    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });
    fireEvent.change(screen.getByPlaceholderText('e.g. "split power-users into a separate category"'), {
      target: { value: 'fewer categories' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[1]);
    });

    // The second read lands first, and is the current one.
    await waitFor(() => {
      expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('2');
    });

    // Now the first read lands, carrying the older document.
    await act(async () => { stale.resolve(packWith(undefined)); });

    // It is a superseded answer, so it is not applied. Were it applied, the
    // whole screen — this editor, the diff summary, every section body —
    // would show a pack older than the one on the server, and the next
    // whole-entry risk edit would be seeded from it.
    expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('2');
  });

  // The other order, which the guard alone does not cover: the SAVE's own
  // refresh is the one superseded. Discarding it is right — a later read is
  // already in flight — but it leaves the screen showing the pre-save pack
  // until that read lands, and an area's entry is seeded from the pack and
  // applies WHOLE, so a mapping-only edit made in that gap would send the old
  // override straight back.
  //
  // The editor is frozen for those few hundred milliseconds instead, which
  // removes the window rather than managing it.
  it('freezes the editor until a current pack has landed', async () => {
    const saveRefresh = deferred<unknown>();
    const regenRefresh = deferred<unknown>();
    queueReads(
      packWith(undefined),
      // The save's refresh, held open...
      saveRefresh.promise,
      // ...and the regeneration's, started after it, which supersedes it.
      regenRefresh.promise,
    );
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });

    // The save's refresh lands second and is discarded. The regeneration's is
    // still open, so the editor is not offering an edit against a pack that is
    // about to be replaced.
    await act(async () => { saveRefresh.resolve(packWith(undefined)); });
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();

    // When the current read lands it carries the save, and the editor opens
    // again showing what was stored.
    await act(async () => { regenRefresh.resolve(packWith(2)); });
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();
    expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('2');
  });

  // The case two narrower versions of this guard both missed: the read that
  // superseded the save's own refresh then FAILS.
  //
  // Nothing is left in flight, so a freeze keyed on "a read is outstanding"
  // lifts — with the pre-save pack still on screen. The reviewer's next
  // mapping-only edit is seeded from it and, because an entry applies whole,
  // erases the override that was successfully saved moments earlier.
  //
  // What the editor is frozen on is therefore not "a read is in flight" but
  // "the newest read has not applied", which covers in flight, superseded and
  // failed with one condition.
  it('stays frozen when the read that superseded the save fails', async () => {
    const saveRefresh = deferred<unknown>();
    const regenRefresh = deferred<unknown>();
    queueReads(packWith(undefined), saveRefresh.promise, regenRefresh.promise);
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    // A regeneration starts after the save, superseding the save's refresh.
    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });

    // The save's refresh is discarded...
    await act(async () => { saveRefresh.resolve(packWith(undefined)); });
    // ...and the read that superseded it fails outright.
    await act(async () => { regenRefresh.reject(new Error('network')); });

    // Nothing is in flight and the pack on screen predates the save, so the
    // editor must stay shut rather than offer an edit that would erase it.
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();
    expect(screen.getByTestId('risk-config-save')).toBeDisabled();
  });

  // A write that LANDED whose refresh then failed. The save is not a failure
  // and must not be reported as one — and the submitted edit has to be retired
  // all the same, because a copy kept past the write shadows the next read.
  // Here that read carries someone else's newer weight.
  it('retires a saved edit even when the refresh after it fails', async () => {
    const failedRefresh = deferred<unknown>();
    const laterRead = deferred<unknown>();
    queueReads(packWith(undefined), failedRefresh.promise, laterRead.promise);
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });
    await act(async () => { failedRefresh.reject(new Error('network')); });

    // The pack on screen is older than the server's, so the editor is shut.
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();

    // A regeneration's read succeeds, carrying a weight someone else set.
    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });
    await act(async () => { laterRead.resolve(packWith(3)); });

    // The editor opens on THAT, not on the 2 this reviewer submitted earlier.
    // A retained draft would still read 2 here, and the next mapping-only edit
    // would write it back over the 3.
    await waitFor(() => {
      expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();
    });
    expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('3');
  });

  // Acceptance copies the pack onto the project. A save that starts after it
  // has read the pack lands on a pack the project has already copied, and the
  // server reports that as a conflict — but the editor should not have offered
  // the edit in the first place.
  it('freezes the editor while the pack is being accepted', async () => {
    const accept = deferred<unknown>();
    queueReads(packWith(undefined));
    (packGenApi.accept as jest.Mock).mockReturnValue(accept.promise);
    (packGenApi.getProject as jest.Mock).mockResolvedValue(project);

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue to discovery' }));
    });

    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();
    expect(screen.getByTestId('risk-config-save')).toBeDisabled();

    await act(async () => { accept.resolve({}); });
  });

  // Two regenerations at once. A single pending-section slot is overwritten by
  // the second and cleared by whichever finishes first, which reopened the
  // editor while the other rewrite was still running.
  it('stays frozen until every regeneration has finished', async () => {
    const areas = deferred<unknown>();
    const metadata = deferred<unknown>();
    queueRegenerations(areas.promise, metadata.promise);
    queueReads(packWith(undefined), packWith(undefined), packWith(2));

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    // The areas section first — the one whose rewrite can rename or drop the
    // very area being edited.
    fireEvent.change(screen.getByPlaceholderText('e.g. "drop the churn area, add weekly engagement"'), {
      target: { value: 'drop churn' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[2]);
    });
    // ...then the metadata section, while the first is still running.
    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });

    // The second finishes. The first is still rewriting the areas.
    await act(async () => { metadata.resolve({ pack_slug: 'acme', section: 'metadata', attempts: 1 }); });
    expect(screen.getByTestId('risk-area-weight-conversion')).toBeDisabled();

    // Only when both are done does the editor open again.
    await act(async () => { areas.resolve({ pack_slug: 'acme', section: 'analysis_areas', attempts: 1 }); });
    await waitFor(() => {
      expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();
    });
  });
});

// The window freezing cannot see: another client.
//
// Freezing the editor covers reads this screen itself started. It says
// nothing about a second tab, or a colleague, who saved while this screen sat
// untouched for twenty minutes — and nothing on this screen is a patch, so
// the next save here re-sends every weight the reviewer can see, including
// the one that changed underneath them.
//
// So the screen sends the fingerprint it was served with the pack, and the
// server refuses a save composed against a configuration that is no longer
// stored.
describe('the fingerprint the screen echoes back', () => {
  const packHashed = (hash: string | undefined, weight?: number) => ({
    ...packWith(weight),
    ...(hash === undefined ? {} : { risk_config_hash: hash }),
  });

  const saveBody = () => {
    const calls = (packGenApi.setRiskConfig as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1][1];
  };

  const openAndSave = async () => {
    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');
    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '2' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });
  };

  it('sends the fingerprint of the pack it is showing', async () => {
    // The second entry is the save's own refresh.
    queueReads(packHashed('hash-a'), packHashed('hash-a', 2));
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });

    await openAndSave();

    expect(saveBody()).toMatchObject({ risk_config_hash: 'hash-a' });
  });

  // The one that matters: the value has to be read off the pack currently on
  // screen, not captured when the screen opened. A regeneration replaces that
  // pack mid-review, and a save still echoing the fingerprint from mount
  // would be refused every time — a 409 on a screen that is perfectly
  // current, which is worse than no check at all because the reviewer cannot
  // get past it.
  it('stamps an edit made AFTER a refresh with the refreshed fingerprint', async () => {
    queueReads(
      packHashed('hash-a'),
      // The regeneration's re-read: a different configuration.
      packHashed('hash-b', 2),
      // The save's own refresh.
      packHashed('hash-b', 2),
    );
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });
    // Queued explicitly, not left to the module factory's default: an earlier
    // test's queueRegenerations is an IMPLEMENTATION, so it survives
    // clearAllMocks with an exhausted queue and throws here. The regeneration
    // then never re-reads the pack, the screen keeps the one it opened with,
    // and the test passes its final assertion for the wrong reason — the
    // fingerprint it wanted to see rejected is the only one that was ever on
    // screen.
    queueRegenerations(Promise.resolve({ pack_slug: 'acme', section: 'metadata', attempts: 1 }));

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });
    await waitFor(() => {
      expect(screen.getByTestId('risk-area-weight-conversion')).toBeEnabled();
    });
    // The premise of the assertion below: the regenerated pack is what is on
    // screen now. Without this the test cannot tell a correct save from one
    // that echoed the only fingerprint it ever had.
    expect(screen.getByTestId('risk-area-weight-conversion')).toHaveValue('2');

    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '3' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    expect(saveBody()).toMatchObject({ risk_config_hash: 'hash-b' });
  });

  // The other ordering, and the hole the first version of this had: the
  // reviewer edits FIRST and the pack refreshes under the half-typed edit.
  //
  // A pending edit outlives a pack refresh — nothing retires it but a
  // successful save — and the taxonomy in it was seeded WHOLE from the older
  // pack, so it still carries the weight a colleague has since changed. Taking
  // the fingerprint at save time would hand that stale body the refreshed
  // pack's fingerprint: the server would find it current, accept it, and
  // revert the colleague, which is the exact defect the fingerprint exists to
  // stop — now with a check in place that says it cannot happen.
  it('keeps the fingerprint an edit was composed against when the pack refreshes under it', async () => {
    queueReads(
      packHashed('hash-a'),
      // The regeneration's read, carrying someone else's risk change.
      packHashed('hash-b', 2),
      // The save's own refresh.
      packHashed('hash-b', 2),
    );
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });
    queueRegenerations(Promise.resolve({ pack_slug: 'acme', section: 'metadata', attempts: 1 }));

    render(
      <MantineProvider>
        {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
        <PackGenStatusPanel project={project as any} onProjectChanged={jest.fn()} />
      </MantineProvider>,
    );
    await screen.findByTestId('risk-config-save');

    // The reviewer types a weight. The edit is anchored to hash-a from here.
    fireEvent.change(screen.getByTestId('risk-area-weight-conversion'), { target: { value: '3' } });

    // Then they regenerate a section, which replaces the pack on screen while
    // their edit sits in the form.
    fireEvent.change(screen.getByPlaceholderText('e.g. "softer tone, mention growth-stage SaaS"'), {
      target: { value: 'softer tone' },
    });
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Regenerate' })[0]);
    });
    await waitFor(() => {
      expect(screen.getByTestId('risk-config-save')).toBeEnabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('risk-config-save'));
    });

    expect(saveBody()).toMatchObject({ risk_config_hash: 'hash-a' });
  });

  // An API older than this dashboard does not serve the field. Sending
  // nothing is right; sending "" would claim the pack carried no fingerprint,
  // which the server reads as a conflict against anything — every save on
  // such a deployment refused, for a reason nobody could act on.
  it('sends no fingerprint when the pack carries none', async () => {
    queueReads(packHashed(undefined), packHashed(undefined, 2));
    (packGenApi.setRiskConfig as jest.Mock).mockResolvedValue({ pack_slug: 'acme', areas: 1 });

    await openAndSave();

    expect(saveBody()).not.toHaveProperty('risk_config_hash');
  });
});
