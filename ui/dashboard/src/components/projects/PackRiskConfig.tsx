'use client';

import { Alert, Button, Group, MultiSelect, NumberInput, Stack, Text } from '@mantine/core';
import { DomainPack } from '@/lib/api';
import { AreaRiskEdit, PackRiskConfigEdit, RiskCategoryEdit } from '@/lib/packgen-api';

// The generated pack's risk configuration, editable before the pack is
// accepted.
//
// This is the first and only moment a customer sees these numbers. A project
// snapshots its area configuration at creation and pack seeds are never
// re-applied, so the weights a pack is accepted with are the weights that
// project runs on until someone edits them one area at a time on the playbook
// page.
//
// It is a direct edit, unlike every other section of draft review, which is
// feedback-and-regenerate. The difference is the shape of the change: a
// reviewer who wants 2.0 instead of 3.0 is not asking for a different
// taxonomy, and re-rolling the section to adjust one number returns a
// different taxonomy with the same objection.
//
// State-free, like PackDraftReview itself: the parent owns the edit and the
// save call, so the project-level onboarding panel and the per-datasource
// modal share one component rather than two copies that drift.
//
// Every input is DISABLED while a save is in flight. The save is one small
// PUT, not an LLM call, so the pause is brief — and it removes a whole class
// of defect rather than managing it: the parent clears its pending edit when
// the save resolves, so an edit typed in between would be reset and reported
// as saved while never having been submitted. Blocking the input is the one
// version of this with nothing to get wrong.

// MIN_WEIGHT is the smallest weight this editor will produce. The ceiling is
// the engine's contract, (0, MAX_WEIGHT], and the server rejects anything
// outside it — this field is what stops a reviewer discovering that by saving.
const MIN_WEIGHT = 0.01;
const MAX_WEIGHT = 3;

// GLOBAL_RISK_CATEGORIES are the engine's cross-cutting ids, available to
// every pack whether or not it declares a taxonomy of its own.
//
// Listed here rather than fetched: this screen belongs to a deployment whose
// API is the same build as its dashboard, and the alternative is a request
// per draft review for three strings that change with the engine, not with
// the pack. The playbook page reads them from the served calibration because
// it edits a LIVE project, whose API can be older than the dashboard.
const GLOBAL_RISK_CATEGORIES = ['compliance', 'security', 'data_quality'];

export interface PackRiskConfigProps {
  pack: DomainPack;
  // The reviewer's edit so far, as it will be sent. Empty means "nothing
  // changed yet", and the fields below fall back to the pack's own values.
  edit: PackRiskConfigEdit;
  onChange: (next: PackRiskConfigEdit) => void;
  onSave: () => void;
  saving: boolean;
  error?: string | null;
  saved?: boolean;
  // The weight per category that WINS over whatever the taxonomy declares:
  // the project's own, set on the Insight Scoring page
  // (`scoring.ResolveSeverity` folds it in above the pack). A screen that
  // showed only the pack's number would state the opposite of what the scorer
  // will do.
  // null when they could not be read: the labels then fall back to the
  // pack's own weights and say so.
  categoryWeights?: Record<string, number> | null;
}

export default function PackRiskConfig({
  pack, edit, onChange, onSave, saving, error, saved, categoryWeights: overrides,
}: PackRiskConfigProps) {
  const categoryWeights = overrides ?? undefined;
  // The weight the SCORER will apply: the project's override when it has one,
  // else what the taxonomy declares. Mirrors the playbook editor, which
  // resolves it the same way for the same reason.
  const effectiveWeight = (id: string, declared?: number) => categoryWeights?.[id] ?? declared;
  const taxonomy: RiskCategoryEdit[] = edit.risk_taxonomy ?? (pack.risk_taxonomy ?? []).map((cat) => ({
    id: cat.id,
    label: cat.label,
    description: cat.description,
    weight: cat.weight ?? 1,
  }));

  const areas = [
    ...pack.analysis_areas.base.map((area) => ({ area, where: 'base' })),
    ...Object.entries(pack.analysis_areas.categories || {}).flatMap(([cat, list]) =>
      (list || []).map((area) => ({ area, where: cat })),
    ),
  ];

  const options = [
    ...taxonomy.map((cat) => ({
      value: cat.id,
      label: `${cat.label} (×${effectiveWeight(cat.id, cat.weight)})`,
    })),
    ...GLOBAL_RISK_CATEGORIES
      .filter((id) => !taxonomy.some((cat) => cat.id === id))
      .map((id) => {
        // A global id the pack says nothing about still carries the project's
        // weight, which is how a deployment weights `compliance` without any
        // pack declaring a taxonomy at all.
        const weight = categoryWeights?.[id];
        const name = id.replace(/[_-]+/g, ' ');
        return { value: id, label: weight ? `${name} (×${weight})` : name };
      }),
  ];

  // The current value for one area: the reviewer's edit when they have
  // touched it, else what the pack declares.
  const areaEdit = (id: string, fallback: { risk_categories?: string[]; severity_weight?: number }): AreaRiskEdit => {
    const pending = edit.areas?.[id];
    if (pending) return pending;
    return {
      risk_categories: fallback.risk_categories ?? [],
      severity_weight: fallback.severity_weight ?? null,
    };
  };

  const setWeight = (index: number, weight: number) => {
    const next = taxonomy.map((cat, i) => (i === index ? { ...cat, weight } : cat));
    onChange({ ...edit, risk_taxonomy: next });
  };

  const setArea = (id: string, patch: Partial<AreaRiskEdit>, current: AreaRiskEdit) => {
    onChange({ ...edit, areas: { ...(edit.areas || {}), [id]: { ...current, ...patch } } });
  };

  return (
    <div style={{ borderTop: '1px solid var(--db-border-default)', paddingTop: 12 }}>
      <Group justify="space-between" mb={6}>
        <Text size="sm" fw={500}>Business risk &amp; severity weights</Text>
        {overrides === null && (
          <Text size="xs" c="orange" data-testid="risk-overrides-unavailable">
            Insight Scoring weights could not be read; the weights shown are the pack&apos;s own.
          </Text>
        )}
        {overrides === undefined && (
          <Text size="xs" c="dimmed" data-testid="risk-overrides-loading">
            Loading Insight Scoring weights; until then the weights shown are the pack&apos;s own.
          </Text>
        )}
        <Button size="xs" variant="default" onClick={onSave} loading={saving} data-testid="risk-config-save">
          Save risk settings
        </Button>
      </Group>
      <Text size="xs" c="dimmed" mb="sm">
        What kind of risk each area finds, and what that is worth. A finding&apos;s severity is its measured
        magnitude × this weight, so a 3.0 category lifts a small finding above a middling one elsewhere.
        The project keeps these numbers from the moment you accept the pack.
      </Text>

      {error && (
        <Alert color="red" mb="sm" data-testid="risk-config-error">{error}</Alert>
      )}
      {/* Deliberately the same shape as the error above it, differing only in
          colour. It was a dimmed caption, which sat three lines below the Save
          button and read as part of the paragraph above it — a reviewer who
          had just seen the red alert on a conflict reported missing the
          success entirely, which makes silence and success look alike on the
          one screen where a save that did not land costs a weight. */}
      {saved && !error && (
        <Alert color="green" mb="sm" data-testid="risk-config-saved">Risk settings saved.</Alert>
      )}

      {taxonomy.length === 0 ? (
        <Text size="xs" c="dimmed" data-testid="risk-config-no-taxonomy">
          This pack declares no risk categories. Its areas can still be mapped to the platform&apos;s own
          ({GLOBAL_RISK_CATEGORIES.join(', ')}), and every area keeps the default weight.
        </Text>
      ) : (
        <Stack gap="xs" mb="md" data-testid="risk-taxonomy">
          {taxonomy.map((cat, i) => (
            <Group key={cat.id} gap="sm" align="flex-start" wrap="nowrap">
              <div style={{ flex: 1 }}>
                <Text size="xs" fw={500}>{cat.label}</Text>
                <Text size="xs" c="dimmed">{cat.description || cat.id}</Text>
                {/* An override makes the number beside this one inert, and a
                    reviewer adjusting it would be changing nothing. Said here
                    rather than left to be discovered after a run, and naming
                    the page where the override is set — the deployment
                    default or this project's own. */}
                {categoryWeights?.[cat.id] !== undefined && (
                  <Text size="xs" c="orange" data-testid={`risk-weight-overridden-${cat.id}`}>
                    Insight Scoring weights it ×{categoryWeights[cat.id]} for this project, which wins over the pack&apos;s.
                  </Text>
                )}
              </div>
              <NumberInput
                label="Severity weight"
                aria-label={`Weight for ${cat.label}`}
                data-testid={`risk-weight-${cat.id}`}
                value={cat.weight}
                min={MIN_WEIGHT}
                max={MAX_WEIGHT}
                step={0.05}
                decimalScale={2}
                size="xs"
                w={110}
                disabled={saving}
                onChange={(v) => {
                  // An empty field is someone mid-edit, not an instruction: a
                  // category's weight is required, so there is nothing to
                  // store for "". The stored value stays put until they type
                  // a number.
                  if (v === '' || v === null) return;
                  setWeight(i, Number(v));
                }}
              />
            </Group>
          ))}
        </Stack>
      )}

      <Stack gap="sm" data-testid="risk-area-mappings">
        {areas.map(({ area, where }) => {
          const current = areaEdit(area.id, area);
          return (
            <Group key={`${where}:${area.id}`} gap="sm" align="flex-start" wrap="nowrap">
              <div style={{ flex: 1, minWidth: 0 }}>
                <Text size="xs" fw={500}>{area.name}</Text>
                <Text size="xs" c="dimmed">{where === 'base' ? 'base area' : `category: ${where}`}</Text>
              </div>
              <MultiSelect
                label="Risk categories"
                aria-label={`Risk categories for ${area.name}`}
                data-testid={`risk-area-${area.id}`}
                data={options}
                value={current.risk_categories}
                disabled={saving || options.length === 0}
                size="xs"
                w={260}
                searchable
                clearable
                onChange={(v) => setArea(area.id, { risk_categories: v }, current)}
              />
              <NumberInput
                label="Severity weight override"
                aria-label={`Weight override for ${area.name}`}
                data-testid={`risk-area-weight-${area.id}`}
                placeholder="from categories"
                value={current.severity_weight ?? ''}
                min={MIN_WEIGHT}
                max={MAX_WEIGHT}
                step={0.05}
                decimalScale={2}
                size="xs"
                w={150}
                disabled={saving}
                onChange={(v) => setArea(
                  area.id,
                  // Cleared means NO override, not zero: zero is not a legal
                  // weight and is the one value that would remove every
                  // finding in the area from the ranking.
                  { severity_weight: v === '' || v === null ? null : Number(v) },
                  current,
                )}
              />
            </Group>
          );
        })}
      </Stack>
    </div>
  );
}
