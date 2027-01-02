'use client';

import { Badge, Button, Group, Stack, Text, Textarea } from '@mantine/core';
import { DomainPack } from '@/lib/api';
import { PackRiskConfigEdit } from '@/lib/packgen-api';
import DraftDiffSummary from './DraftDiffSummary';
import PackRiskConfig from './PackRiskConfig';

// PackDraftReview renders the per-section review + regenerate affordance
// for a generated domain pack. It is deliberately state-free: the parent
// owns the feedback / lastFeedback / regenerating state and the
// regenerate call, so the SAME review UI drives both the project-level
// primary onboarding (PackGenStatusPanel) and the per-datasource
// secondary flow (WarehousePackGenModal). "Treat all the steps the same"
// is enforced by there being one component, not two copies.

export interface PackDraftReviewProps {
  pack: DomainPack;
  feedback: Record<string, string>;
  lastFeedback: Record<string, string>;
  // The sections with a regeneration in flight. A SET rather than one id:
  // nothing stops a reviewer starting a second section while the first is
  // still running, and a single slot is overwritten by the second and cleared
  // by whichever finishes first — which let the risk editor reopen while an
  // areas rewrite was still in flight.
  regenerating: ReadonlySet<string>;
  onFeedbackChange: (section: string, value: string) => void;
  onRegenerate: (section: string) => void;
  // The risk configuration is EDITED rather than regenerated, so it carries
  // its own state and its own save. The parent owns both, like everything
  // else here.
  risk: PackRiskConfigEdit;
  onRiskChange: (next: PackRiskConfigEdit) => void;
  onRiskSave: () => void;
  // True whenever the risk editor must not be edited: anything in flight that
  // can change the pack or the project, and any state in which the pack on
  // screen is not known to be current.
  //
  // Derived by the parent from one place rather than assembled here, because a
  // condition spread across two components grows a missing term every time an
  // operation is added — a regeneration of another section, an acceptance, a
  // refresh that failed. Each of those was a separate review finding.
  riskBusy: boolean;
  riskError?: string | null;
  riskSaved?: boolean;
  // The project's own per-category weights, which win over the pack's.
  // null: the overrides could not be read (see useCategoryWeightOverrides).
  categoryWeights?: Record<string, number> | null;
}

export default function PackDraftReview({
  pack, feedback, lastFeedback, regenerating, onFeedbackChange, onRegenerate,
  risk, onRiskChange, onRiskSave, riskBusy, riskError, riskSaved, categoryWeights,
}: PackDraftReviewProps) {
  const section = (
    title: string,
    id: string,
    value: string,
    hint: string,
    monospace?: boolean,
  ) => (
    <DraftSection
      title={title}
      section={id}
      value={value}
      feedback={feedback[id] || ''}
      lastFeedback={lastFeedback[id]}
      hint={hint}
      onFeedback={(v) => onFeedbackChange(id, v)}
      onRegenerate={() => onRegenerate(id)}
      busy={regenerating.has(id)}
      monospace={monospace}
    />
  );

  return (
    <Stack gap="md">
      <DraftDiffSummary draft={pack} />
      {section('Pack metadata', 'metadata',
        `${pack.name} (${pack.slug}) — ${pack.description || 'no description'}`,
        'e.g. "softer tone, mention growth-stage SaaS"')}
      {section(`Categories (${pack.categories.length})`, 'categories',
        pack.categories.map((c) => `• ${c.name} — ${c.description}`).join('\n'),
        'e.g. "split power-users into a separate category"')}
      {section(`Analysis areas (${pack.analysis_areas.base.length})`, 'analysis_areas',
        pack.analysis_areas.base.map((a) => `[P${a.priority}] ${a.name} — ${a.description}`).join('\n'),
        'e.g. "drop the churn area, add weekly engagement"')}
      {/* Directly above the prompts, because it is the one block here that is
          edited rather than regenerated — and because the weights a pack is
          accepted with are the ones its project runs on. */}
      <PackRiskConfig
        pack={pack}
        edit={risk}
        onChange={onRiskChange}
        onSave={onRiskSave}
        // One condition, owned by the parent: see PackDraftReviewProps.
        // Enumerating here which operations matter is what produced four
        // rounds of findings — each one a different operation that had been
        // left out of the list.
        saving={riskBusy}
        error={riskError}
        saved={riskSaved}
        categoryWeights={categoryWeights}
      />
      {section('Profile schema', 'profile_schema',
        JSON.stringify(pack.profile_schema.base, null, 2),
        'e.g. "add a tier_count field"', true)}
      {section('Base context prompt', 'base_context',
        pack.prompts.base.base_context,
        'e.g. "emphasize that the data is event-level, not aggregated"', true)}
      {section('Exploration prompt', 'exploration',
        pack.prompts.base.exploration,
        'e.g. "encourage cohort comparisons over week-over-week"', true)}
      {section('Recommendations prompt', 'recommendations',
        pack.prompts.base.recommendations,
        'e.g. "make recommendations more actionable for marketing"', true)}
    </Stack>
  );
}

// DraftSection is one reviewable slice of a draft pack: a read-only
// rendering + a feedback box + a Regenerate button. Extracted here so
// both pack-gen review surfaces share it verbatim.
export function DraftSection({
  title, value, feedback, lastFeedback, hint, onFeedback, onRegenerate, busy, monospace,
}: {
  title: string;
  section: string;
  value: string;
  feedback: string;
  lastFeedback?: string;
  hint?: string;
  onFeedback: (v: string) => void;
  onRegenerate: () => void;
  busy: boolean;
  monospace?: boolean;
}) {
  return (
    <div style={{ borderTop: '1px solid var(--db-border-default)', paddingTop: 12 }}>
      <Group justify="space-between" mb={6}>
        <Group gap={6}>
          <Text size="sm" fw={500}>{title}</Text>
          {lastFeedback && (
            <Badge size="xs" variant="light" color="gray" title={`Previous feedback: ${lastFeedback}`}>
              regenerated
            </Badge>
          )}
        </Group>
      </Group>
      <pre style={{
        background: 'var(--db-bg-muted)',
        padding: 8,
        borderRadius: 'var(--db-radius)',
        fontFamily: monospace ? 'monospace' : 'inherit',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
        margin: 0,
        maxHeight: 240,
        overflow: 'auto',
      }}>{value}</pre>
      <Group align="flex-start" gap="xs" mt={8}>
        <Textarea
          placeholder={hint || 'Feedback for this section'}
          value={feedback}
          onChange={(e) => onFeedback(e.target.value)}
          autosize minRows={1} maxRows={4}
          style={{ flex: 1 }}
          size="xs"
        />
        <Button size="xs" variant="default" onClick={onRegenerate} loading={busy}>Regenerate</Button>
      </Group>
    </div>
  );
}
