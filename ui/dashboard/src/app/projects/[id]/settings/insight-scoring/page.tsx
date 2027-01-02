'use client';

// Insight Scoring: how much each business-risk category matters to this
// project, with a preview of what a change would have done to its last run.
//
// One table. The pack's taxonomy is the starting point and this project's own
// weight wins over it. A save replaces the table whole — clearing a weight is
// a legitimate edit — and the last save wins.
//
// Reached from Settings → Advanced rather than from the sidebar, and shaped
// like the schema editor beside it: most projects never change a weight, and
// the ones that do change it once. A full page rather than a panel, because
// the preview needs the room.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Alert, Button, Group, Loader, Stack, Text, Title } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconArrowLeft } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import FeatureUpgrade from '@/components/features/FeatureUpgrade';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { useScoringEngines, engineFor } from '@/components/scoring/useScoringEngines';
import CategoryWeightTable, { validWeight } from '@/components/scoring/CategoryWeightTable';
import ScoringPreview from '@/components/scoring/ScoringPreview';
import { usePermissions } from '@/components/PermissionProvider';
import {
  insightScoringApi,
  weightOf,
  type CategoryWeights,
  type InsightScoringView,
  type ScoringPreview as Preview,
} from '@/lib/insight-scoring-api';

// How long the page waits after the last keystroke before asking for a preview.
const PREVIEW_DEBOUNCE_MS = 400;

function sameTable(a: CategoryWeights, b: CategoryWeights): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => weightOf(b, k) === a[k]);
}

export default function InsightScoringPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { enabled, loading: capsLoading } = useFeatureEnabled('insight-scoring');
  // Saving weights follows the settings.manage permission (admin by default).
  const { can, resolved: permissionsResolved } = usePermissions();
  const engines = useScoringEngines();
  const maxWeight = engineFor(engines, engines?.current_version)?.severity?.max_weight;

  const [view, setView] = useState<InsightScoringView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<CategoryWeights>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewSeq = useRef(0);

  // The save answers with the resolved view, so this read happens once, on
  // mount. A failed read shows its message and no table rather than an empty
  // one that reads as "nothing is weighted".
  const load = useCallback(async () => {
    try {
      setView(await insightScoringApi.get(id));
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [id]);

  useEffect(() => {
    if (capsLoading || !enabled) return;
    load();
  }, [capsLoading, enabled, load]);

  // The draft starts from what the project stores, and is re-seeded on a fresh
  // read after a save.
  useEffect(() => {
    if (view) setDraft({ ...view.project.category_weights });
  }, [view]);

  const dirty = view !== null && !sameTable(draft, view.project.category_weights);
  const invalid = useMemo(
    () => Object.values(draft).some((w) => !validWeight(w, maxWeight)),
    [draft, maxWeight],
  );

  // The preview, debounced, for the draft as it stands. Out-of-order answers
  // are dropped so a slow early request cannot overwrite a later one.
  // Admin-only, like the edit it previews: the route refuses anyone else.
  const editable = permissionsResolved && can('settings.manage', 'admin');
  useEffect(() => {
    // Every change invalidates the answer in flight and the one on screen: a
    // preview is only shown for the table it was computed for.
    const seq = ++previewSeq.current;
    setPreview(null);
    setPreviewError(null);
    if (!view || invalid || !editable) {
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      insightScoringApi.preview(id, draft)
        .then((p) => {
          if (previewSeq.current !== seq) return;
          setPreview(p);
          setPreviewError(null);
        })
        .catch((e) => { if (previewSeq.current === seq) setPreviewError((e as Error).message); })
        .finally(() => { if (previewSeq.current === seq) setPreviewLoading(false); });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [id, view, draft, invalid, editable]);

  const setWeight = (catId: string, weight: number | undefined) => {
    setDraft((prev) => {
      const next = { ...prev };
      if (weight === undefined) delete next[catId];
      else next[catId] = weight;
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      setView(await insightScoringApi.saveProject(id, draft));
      notifications.show({
        title: 'Saved',
        message: 'The next discovery run uses these weights.',
        color: 'green',
      });
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (capsLoading) {
    return <Shell><Group justify="center" mt="xl"><Loader /></Group></Shell>;
  }
  if (!enabled) {
    return <Shell><FeatureUpgrade featureKey="insight-scoring" /></Shell>;
  }

  return (
    <Shell>
      <Stack gap="md" maw={960}>
        <Button
          variant="subtle"
          // #advanced, not the bare settings route: this page is reached from
          // the Advanced tab, and the settings page honours the hash. Without
          // it, Back lands on General -- where the link that got you here is
          // not even visible.
          onClick={() => router.push(`/projects/${id}/settings#advanced`)}
          leftSection={<IconArrowLeft size={16} />}
          size="sm"
          w="fit-content"
          data-testid="back-to-settings"
        >
          Back to settings
        </Button>
        <div>
          <Title order={3}>Insight Scoring</Title>
          <Text size="sm" c="dimmed">
            Severity is the magnitude discovery measured, multiplied by the weight of the finding&apos;s
            business-risk category. Set how much each category matters to this project; the next run
            reads it.
          </Text>
        </div>

        {loadError && (
          <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="load-error">{loadError}</Alert>
        )}
        {!view && !loadError && <Group justify="center"><Loader /></Group>}

        {view && (
          <>
            <CategoryWeightTable
              view={view}
              draft={draft}
              // Frozen while a save is in flight: its answer re-seeds the
              // table, which would otherwise discard an edit made meanwhile.
              editable={editable && !saving}
              maxWeight={maxWeight}
              onChange={setWeight}
            />
            <Text size="xs" c="dimmed" data-testid="weights-hint">
              A weight must be a number above 0{maxWeight ? ` and at most ${maxWeight}` : ''}. To go back to the
              Playbook&apos;s own weight for a category, clear it with × rather than setting it to zero.
            </Text>
            <Text size="xs" c="dimmed">
              An analysis area is weighted by the largest weight among its categories that have one; a category
              marked &ldquo;Not weighted&rdquo; is skipped, and an area none of whose categories is weighted counts
              as ×1. An area with its own weight on the Playbook page ignores category weights.
            </Text>
            {/* What a weight DOES, not how magnitude is chosen.
                Five review rounds each found another rule this paragraph
                elided -- the area multiplier, the baseline, which figures
                qualify, engine-level versus per-area fallback, then the home
                currency and amount-before-share precedence. Each fix added a
                clause, and a hint beside a table was being asked to specify a
                six-rule algorithm.
                The rules belong in docs/insight-scoring.md, which can state
                them completely, and the answer for any PARTICULAR finding is
                on its own severity card, which names the input it actually
                got. Neither is a sentence here. */}
            <Text size="xs" c="dimmed" data-testid="magnitude-hint">
              A weight multiplies the magnitude the engine measured for a finding in that area, and severity is
              capped at 1.00. Magnitude comes from a checked figure where the finding has one the engine can
              rank, and from a fixed fallback where it does not — so a weight can move a finding that was never
              quantified. Each finding&apos;s severity card names which input it got, and
              docs/insight-scoring.md has the full rule.
            </Text>

            {saveError && (
              <Alert color="red" icon={<IconAlertCircle size={16} />} data-testid="save-error">{saveError}</Alert>
            )}
            {editable ? (
              <Group>
                <Button onClick={save} loading={saving} disabled={!dirty || invalid} data-testid="save-weights">
                  Save project weights
                </Button>
                <Button
                  variant="default"
                  disabled={!dirty || saving}
                  onClick={() => setDraft({ ...view.project.category_weights })}
                  data-testid="discard-weights"
                >
                  Discard
                </Button>
              </Group>
            ) : (
              <Text size="sm" c="dimmed" data-testid="read-only-note">Only an admin can change these weights.</Text>
            )}

            {editable && (
              <ScoringPreview projectId={id} preview={preview} loading={previewLoading} error={previewError} />
            )}
          </>
        )}
      </Stack>
    </Shell>
  );
}
