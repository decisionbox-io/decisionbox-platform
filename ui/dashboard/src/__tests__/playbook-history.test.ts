// What a revision produced is not stored anywhere: the log records only what
// each revision REPLACED. So "after" has to be derived — from the next
// revision to touch the same area, or from the Playbook as it stands now — and
// getting that derivation wrong would show a diff that never happened.
//
// The blocker rule is the other thing worth pinning down. Undo is newest-first
// per area, because putting an older snapshot back over a newer change would
// discard the newer one silently.
import { DomainPack, PackAnalysisArea, PackRevision } from '@/lib/api';
import { readHistory, changeKind, collapseUnchanged } from '@/lib/playbook-history';

const area = (id: string, over: Partial<PackAnalysisArea> = {}): PackAnalysisArea => ({
  id, name: id, description: '', keywords: [], priority: 2, prompt: `${id} text`, ...over,
});

const rev = (revision: number, areaIds: string[], before: PackAnalysisArea[], over: Partial<PackRevision> = {}): PackRevision => ({
  revision, origin: 'user', area_ids: areaIds, before, created_at: '2026-11-01T00:00:00Z', ...over,
});

function pack(revisions: PackRevision[], current: PackAnalysisArea[]): DomainPack {
  return {
    slug: 'acme-retail',
    revision: revisions.length ? Math.max(...revisions.map(r => r.revision)) : 0,
    revisions,
    analysis_areas: { base: current, categories: {} },
  } as unknown as DomainPack;
}

describe('readHistory — deriving what a revision produced', () => {
  it('reads the next revision’s snapshot as this one’s result', () => {
    // r5 replaced "v1" with something; r6 then replaced "v2". So r5 produced
    // v2 — recorded by r6, not by r5.
    const entries = readHistory(pack(
      [
        rev(5, ['aging'], [area('aging', { prompt: 'v1' })]),
        rev(6, ['aging'], [area('aging', { prompt: 'v2' })]),
      ],
      [area('aging', { prompt: 'v3' })],
    ));

    const r5 = entries.find(e => e.revision.revision === 5)!;
    expect(r5.changes[0].before?.prompt).toBe('v1');
    expect(r5.changes[0].after?.prompt).toBe('v2');
    expect(r5.changes[0].afterIsCurrent).toBe(false);
  });

  it('reads the live Playbook as the newest change’s result', () => {
    const entries = readHistory(pack(
      [rev(6, ['aging'], [area('aging', { prompt: 'v2' })])],
      [area('aging', { prompt: 'v3' })],
    ));
    expect(entries[0].changes[0].after?.prompt).toBe('v3');
    expect(entries[0].changes[0].afterIsCurrent).toBe(true);
  });

  // The current pack splits areas between `base` and the category buckets, and
  // a chat-added area lands in a category. Looking only at `base` would report
  // every added area as removed.
  it('finds a current area in a category bucket, not just in base', () => {
    const p = pack([rev(6, ['stock-cover'], [])], [area('aging')]);
    p.analysis_areas.categories = { buyers: [area('stock-cover', { prompt: 'cover text' })] };

    const entries = readHistory(p);
    expect(entries[0].changes[0].before).toBeNull();
    expect(entries[0].changes[0].after?.prompt).toBe('cover text');
    expect(changeKind(entries[0])).toBe('added');
  });

  it('reports an area that no longer exists as removed', () => {
    // A merge folded `aging` into another area: r7 snapshotted it and nothing
    // in the Playbook holds it now.
    const entries = readHistory(pack(
      [rev(7, ['aging'], [area('aging')])],
      [area('stock-cover')],
    ));
    expect(entries[0].changes[0].before?.id).toBe('aging');
    expect(entries[0].changes[0].after).toBeNull();
    expect(changeKind(entries[0])).toBe('removed');
  });

  // One revision can both fold an area away and rewrite the survivor.
  it('calls a revision that both removed and edited mixed', () => {
    const entries = readHistory(pack(
      [rev(7, ['aging', 'stock-cover'], [area('aging'), area('stock-cover', { prompt: 'old' })])],
      [area('stock-cover', { prompt: 'new' })],
    ));
    expect(changeKind(entries[0])).toBe('mixed');
  });

  it('lists newest first whatever order the log arrives in', () => {
    const entries = readHistory(pack(
      [
        rev(6, ['b'], []),
        rev(4, ['a'], []),
        rev(5, ['c'], []),
      ],
      [area('a'), area('b'), area('c')],
    ));
    expect(entries.map(e => e.revision.revision)).toEqual([6, 5, 4]);
  });

  it('has nothing to read without a pack', () => {
    expect(readHistory(null)).toEqual([]);
    expect(readHistory(pack([], []))).toEqual([]);
  });
});

describe('readHistory — what can still be undone', () => {
  it('blocks a revision a later one overwrote, naming the next step back', () => {
    const entries = readHistory(pack(
      [
        rev(5, ['aging'], [area('aging', { prompt: 'v1' })]),
        rev(6, ['aging'], [area('aging', { prompt: 'v2' })]),
        rev(7, ['aging'], [area('aging', { prompt: 'v3' })]),
      ],
      [area('aging', { prompt: 'v4' })],
    ));

    const byRev = Object.fromEntries(entries.map(e => [e.revision.revision, e]));
    // The newest is undoable; the older two are not, and each names the
    // EARLIEST revision in the way — the one to undo next.
    expect(byRev[7].blocker).toBeNull();
    expect(byRev[6].blocker).toEqual({ revision: 7, areaId: 'aging' });
    expect(byRev[5].blocker).toEqual({ revision: 6, areaId: 'aging' });
  });

  // A chain: each entry names the next step back, not the end of the chain.
  // The server's own 409 names the earliest blocker too, so a stale page and a
  // refusal agree on the number.
  it('names the next step back, hop by hop', () => {
    const entries = readHistory(pack(
      [
        rev(5, ['a', 'b'], [area('a'), area('b')]),
        rev(6, ['a', 'b'], [area('a'), area('b')]),
        rev(7, ['a'], [area('a')]),
      ],
      [area('a'), area('b')],
    ));
    const byRev = Object.fromEntries(entries.map(e => [e.revision.revision, e]));
    expect(byRev[5].blocker?.revision).toBe(6);
    expect(byRev[6].blocker?.revision).toBe(7);
    expect(byRev[7].blocker).toBeNull();
  });

  it('leaves revisions touching different areas independently undoable', () => {
    const entries = readHistory(pack(
      [
        rev(5, ['aging'], [area('aging')]),
        rev(6, ['stock-cover'], []),
      ],
      [area('aging'), area('stock-cover')],
    ));
    expect(entries.every(e => e.blocker === null)).toBe(true);
  });

  // A later revision that overlaps on only ONE of several areas still blocks:
  // the undo writes all of them.
  it('blocks on a single overlapping area', () => {
    const entries = readHistory(pack(
      [
        rev(5, ['aging', 'stock-cover'], [area('aging'), area('stock-cover')]),
        rev(6, ['stock-cover'], [area('stock-cover')]),
      ],
      [area('aging'), area('stock-cover')],
    ));
    const r5 = entries.find(e => e.revision.revision === 5)!;
    expect(r5.blocker).toEqual({ revision: 6, areaId: 'stock-cover' });
  });
});

// An analysis prompt is thousands of characters of which a change touches a
// handful of lines. Showing all of it is how a diff hides what it is for.
describe('collapseUnchanged', () => {
  const same = (text: string) => ({ kind: 'same' as const, text });

  it('keeps context either side of a change and counts the rest', () => {
    const lines = [
      ...Array.from({ length: 10 }, (_, i) => same(`head ${i}`)),
      { kind: 'removed' as const, text: 'old line' },
      { kind: 'added' as const, text: 'new line' },
      ...Array.from({ length: 10 }, (_, i) => same(`tail ${i}`)),
    ];
    const shown = collapseUnchanged(lines, 2);

    expect(shown[0]).toEqual({ gap: 8 });
    expect(shown.slice(1, 3).map(s => s.text)).toEqual(['head 8', 'head 9']);
    expect(shown.find(s => s.text === 'old line')?.kind).toBe('removed');
    expect(shown.find(s => s.text === 'new line')?.kind).toBe('added');
    expect(shown[shown.length - 1]).toEqual({ gap: 8 });
    // 8 + 2 + 2 changed + 2 + 8 → two gap markers and six lines.
    expect(shown.filter(s => s.gap).length).toBe(2);
  });

  it('collapses nothing when every line is near a change', () => {
    const lines = [same('a'), { kind: 'added' as const, text: 'b' }, same('c')];
    expect(collapseUnchanged(lines, 2)).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'added', text: 'b' },
      { kind: 'same', text: 'c' },
    ]);
  });

  it('merges two nearby changes rather than cutting between them', () => {
    const lines = [
      { kind: 'added' as const, text: 'x' },
      same('1'), same('2'),
      { kind: 'added' as const, text: 'y' },
    ];
    expect(collapseUnchanged(lines, 2).filter(s => s.gap).length).toBe(0);
  });
});
