'use client';

import { Divider, Group, Stack, Text, UnstyledButton } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import type { Scoring, ScoringEngine } from '@/lib/api';
import { confidenceMeta, confidenceWords, dockWords, formatDock, formatScore } from './confidenceMeta';
import { figureWords, notQuantified, severityMeta, severityWords, weightWords } from './severityMeta';
import { matrixCellWords, priorityMeta, priorityWords } from './priorityMeta';
import { engineFor, useScoringEngines } from './useScoringEngines';

// Why a finding is where it is, for whichever axis was opened — or all three
// on a detail page.
//
// TWO READERS, and they want different things (#527 R2.1). The hover is opened
// by someone scanning a list who wants to know whether to care, so it is the
// sentences and nothing else: an axis heading and a line or two in their own
// words. The detail page is opened by someone who has already decided to look,
// so it carries all three axes and the full derivation under one disclosure.
//
// The arithmetic is offered ONLY on the detail page (#621). It was briefly on
// the hover too, behind a control, and a hover card cannot host one: it is
// dismissed by pointer-out and repositions when its content grows, so
// expanding the derivation moved the card out from under the pointer and threw
// the state away. Three fixes each traded one failure for another, because the
// container was the problem. The detail page's disclosure is an ordinary
// focusable button and carries strictly more than a hover ever did -- all
// three axes, each axis's engine-written reason, the engine version -- so
// nothing was lost by taking the control off the hover.
//
// The copy lives in the three *Meta modules as pure functions over what the
// document stores, so each sentence is unit-testable without a render and
// there is exactly one place per axis that decides what to say.
//
// Inside the disclosure the arithmetic adds up exactly, and that is a property
// of the stored data rather than of this component. The engine trims a
// deduction the cap or the floor reduced, and drops one trimmed to nothing, so
// that base − Σamounts == final always holds. The one exception is the
// severity clamp, which this renders as the pre-clamp product AND the cap it
// was held to, because a product of 2.00 shown as 1.00 with no explanation is
// the one thing a breakdown must never do.
//
// Everything except the cutoff lines comes off the document. The cutoffs come
// from the engine the document says scored it, so an API older than the agent
// costs those lines and nothing else.

export type ScoringAxis = 'confidence' | 'severity' | 'priority' | 'all';

// cutoffWords says which band boundary a score crossed, as a parenthetical on
// the score it explains.
//
// Only the three scored confidence bands have one. `not_confirmed` and
// `unverifiable` come from the verdict and are terminal, so there is no
// boundary to name.
function cutoffWords(label: string, band: string, high: number, medium: number): string {
  switch (band) {
    case 'high':
      return `${label} at or above ${formatScore(high)}`;
    case 'medium':
      return `${label} at or above ${formatScore(medium)}`;
    case 'low':
      return `${label} below ${formatScore(medium)}`;
    default:
      return '';
  }
}

// terminalBands are the two decided by the verdict rather than by a cutoff.
const terminalBands = new Set(['not_confirmed', 'unverifiable']);

/** A row of the derivation: a label, its value, and an optional note after it. */
function Row({ label, value, note, testId, noteTestId, dimmed, strong }: {
  label: string;
  value: string;
  note?: string;
  testId?: string;
  noteTestId?: string;
  dimmed?: boolean;
  strong?: boolean;
}) {
  return (
    <Group justify="space-between" gap="xs" wrap="nowrap" align="flex-start">
      <Text size="xs" c={dimmed ? 'dimmed' : undefined} fw={strong ? 600 : undefined} style={{ flex: 1 }}>
        {label}
      </Text>
      <Group gap={6} wrap="wrap" justify="flex-end" style={{ flexShrink: 1, minWidth: 0 }}>
        <Text size="xs" fw={strong ? 700 : 600} data-testid={testId} style={{ whiteSpace: 'nowrap' }}>
          {value}
        </Text>
        {/* The note WRAPS, unlike the value beside it. One of them is the long
            "set by the validation verdict, not by a score cutoff" line, which
            a terminal confidence band always carries -- nowrap clipped it
            inside the detail page's Card. */}
        {note && (
          <Text size="xs" c="dimmed" data-testid={noteTestId} style={{ textAlign: 'right' }}>({note})</Text>
        )}
      </Group>
    </Group>
  );
}

/** `<Axis>: <value>` — the line that tells a reader which High they are looking at. */
function AxisHeading({ axis, value, testId }: { axis: string; value: string; testId: string }) {
  return (
    <Text size="sm" fw={600} data-testid={testId}>{`${axis}: ${value}`}</Text>
  );
}

function Sentence({ children, testId }: { children: string; testId?: string }) {
  return <Text size="xs" c="dimmed" data-testid={testId}>{children}</Text>;
}

// --- The default view, per axis -------------------------------------------

function PrioritySummary({ scoring }: { scoring: Scoring }) {
  const meta = priorityMeta(scoring.priority_tier);
  const words = priorityWords(scoring.severity_band, scoring.confidence_band);
  return (
    <>
      <AxisHeading axis="Priority" value={meta.label} testId="priority-heading" />
      <Sentence testId="priority-words">{words || meta.gloss}</Sentence>
    </>
  );
}

function SeveritySummary({ scoring, analysisArea, inherited }: {
  scoring: Scoring;
  analysisArea?: string;
  inherited?: boolean;
}) {
  const meta = severityMeta(scoring.severity_band);
  const driver = severityWords(scoring.severity_driver);
  // Both default to 0 here for the same reason the derivation does: this
  // section only renders for a document with a severity band, and on such a
  // document an absent score is a zero one.
  const weight = weightWords(
    scoring.area_weight, scoring.weight_source, analysisArea,
    scoring.magnitude_score ?? 0, scoring.severity_score ?? 0,
  );
  return (
    <>
      <AxisHeading axis="Severity" value={meta.short} testId="severity-heading" />
      {/* A recommendation does not measure its own severity: it takes the
          highest of the insights it cites. So the driver and the weight on
          this card belong to THAT insight, and a card that says "driven by
          34.00%" without saying whose figure that was can contradict the
          recommendation's own citations. */}
      {inherited && (
        <Sentence testId="severity-inherited">
          Taken from the most severe insight this cites, not measured here:
        </Sentence>
      )}
      <Sentence testId="severity-words">{driver || meta.gloss}</Sentence>
      {weight !== '' && <Sentence testId="severity-weight-words">{weight}</Sentence>}
    </>
  );
}

function ConfidenceSummary({ scoring, onDetailPage }: {
  scoring: Scoring;
  /** True for the detail card, where NoValidationCard is also on the page. */
  onDetailPage: boolean;
}) {
  const meta = confidenceMeta(scoring.confidence_band);
  const words = confidenceWords(scoring.confidence_band);
  const docks = dockWords(scoring.confidence_docks);
  return (
    <>
      <AxisHeading axis="Confidence" value={meta.short} testId="confidence-heading" />
      {/* `confidenceWords` has no sentence for `not_confirmed` on purpose:
          NoValidationCard explains that case ON THE DETAIL PAGE, with the one
          action a reader can take about it, and a second wording beside it
          would say the same thing without the action.
          A HOVER has no such card, and without a fallback it rendered a
          heading that repeated the badge and nothing else. So the gloss fills
          in there and only there -- the deliberate silence is kept where the
          thing it defers to actually is. */}
      {(words || !onDetailPage) && (
        <Sentence testId="confidence-words">{words || meta.gloss}</Sentence>
      )}
      {docks.map((d, i) => (
        <Sentence key={i} testId={`confidence-dock-words-${i}`}>{d}</Sentence>
      ))}
    </>
  );
}

// --- The derivation, per axis, inside the disclosure ----------------------

function SeverityDerivation({ scoring, engine }: {
  scoring: Scoring;
  engine?: ScoringEngine;
}) {
  const meta = severityMeta(scoring.severity_band);
  // `?? 0` on a document that HAS a severity band, which is the only shape
  // this section renders. Go omits a zero float, so a legal weight of 0.01 on
  // a magnitude of 0.25 scores 0.00 and arrives as an ABSENT field -- not as
  // an unscored document. Reading it as undefined made the summary claim no
  // direction for a weight that took severity to nothing, while the
  // calculation beside it printed 0.00.
  const magnitude = scoring.magnitude_score ?? 0;
  const weight = scoring.area_weight ?? 1;
  const final = scoring.severity_score ?? 0;
  const driver = scoring.severity_driver;
  const unquantified = notQuantified(driver);

  // engine?.severity rather than engine.severity, and the difference is a
  // crash. An API from before this axis shipped serves engine version 1 with a
  // confidence object and nothing else -- and version 1 is what this build's
  // own documents carry, so the lookup by version matches it and returns an
  // engine whose severity calibration is simply absent. Missing calibration
  // costs the lines that depend on it and nothing else.
  const severityCfg = engine?.severity;
  const cutoff = severityCfg
    ? cutoffWords(meta.short, scoring.severity_band ?? '', severityCfg.cutoffs.high, severityCfg.cutoffs.medium)
    : '';

  // The product the clamp held back, and the cap it was held to. Both are
  // shown only when the clamp actually applied: `severity_score` is the
  // stored number in every case, so the row can never disagree with the band
  // beside it, and the product appears only to explain why it is lower than
  // the multiplication suggests.
  const product = magnitude * weight;
  const clamped = product > 1 + 1e-9;
  // An explicitly configured 1x is SHOWN here, though the summary stays quiet
  // about it: an area that sets its own weight to 1 is overriding a heavier
  // category, which is a decision someone made and which the customization
  // guide promises this card will attribute. An unconfigured 1x (the engine's
  // default) is not a weight and shows nothing.
  const weightSourceWords = scoring.weight_source?.kind === 'area_override'
    ? ' (set for this area)'
    : scoring.weight_source?.category
      ? ` (${scoring.weight_source.category})`
      : '';
  const configuredWeight = weight !== 1 || scoring.weight_source?.kind === 'area_override'
    || scoring.weight_source?.kind === 'category';
  const weightLabel = configuredWeight ? `× ${weight}${weightSourceWords}` : '';

  return (
    <>
      {scoring.severity_reason && (
        <Sentence testId="severity-reason">{scoring.severity_reason}</Sentence>
      )}
      <Row
        label={unquantified ? 'Area baseline — not quantified' : 'Magnitude'}
        value={magnitude.toFixed(2)}
        testId="severity-magnitude"
        dimmed={unquantified}
      />
      {driver?.figure && (
        <Row
          label={driver.kind === 'amount' ? 'From the checked amount' : 'From the checked share'}
          value={figureWords(driver.figure)}
          testId="severity-banded-by"
          dimmed
        />
      )}
      {/* Shown whenever the document states one, and labelled as what it is
          rather than as what banded the magnitude. With amount bands
          unconfigured these are usually two different figures. */}
      {driver?.amount && driver.amount.figure_id !== driver.figure?.figure_id && (
        <Row label="Amount at stake" value={figureWords(driver.amount)} testId="severity-amount" dimmed />
      )}
      {/* Why a grounded amount did not set the band. Two different sentences,
          because there are two different outcomes and one wording for both
          contradicted the line above it: a share-banded document was ranked
          on its share, and a baseline one was ranked on nothing. */}
      {severityCfg && severityCfg.amount_bands.length === 0 && driver?.amount
        && driver.kind === 'share' && (
        <Sentence testId="severity-no-amount-bands">
          No amount thresholds are configured, so the band comes from the share.
        </Sentence>
      )}
      {severityCfg && severityCfg.amount_bands.length === 0 && driver?.amount
        && driver.kind === 'baseline' && (
        <Sentence testId="severity-no-amount-bands">
          No amount thresholds are configured and this finding states no share, so
          nothing could rank the amount and the area baseline applies.
        </Sentence>
      )}
      {weightLabel !== '' && (
        <Row
          label={weightLabel}
          value={clamped ? `= ${product.toFixed(2)}` : ''}
          note={clamped ? `capped at ${final.toFixed(2)}` : undefined}
          testId="severity-weight"
          noteTestId="severity-cap"
          dimmed
        />
      )}
      <Row
        label={`${meta.short} severity score`}
        value={final.toFixed(2)}
        note={cutoff !== '' ? cutoff : undefined}
        testId="severity-final"
        noteTestId="severity-cutoff"
        strong
      />
    </>
  );
}

function ConfidenceDerivation({ scoring, engine }: {
  scoring: Scoring;
  engine?: ScoringEngine;
}) {
  const meta = confidenceMeta(scoring.confidence_band);
  const base = scoring.confidence_base ?? 0;
  const final = scoring.confidence_score ?? 0;
  const docks = scoring.confidence_docks ?? [];
  const band = scoring.confidence_band ?? '';

  const cutoff = terminalBands.has(band)
    ? 'set by the validation verdict, not by a score cutoff'
    : engine
      ? cutoffWords(meta.short, band, engine.confidence.cutoffs.high, engine.confidence.cutoffs.medium)
      : '';

  return (
    <>
      {scoring.confidence_reason && (
        <Sentence testId="confidence-reason">{scoring.confidence_reason}</Sentence>
      )}
      <Row label="Validation verdict" value={formatScore(base)} testId="scoring-base" />
      {docks.map((dock, i) => (
        <Group key={`${dock.code}-${i}`} justify="space-between" gap="xs" wrap="nowrap" align="flex-start">
          <Text size="xs" c="dimmed" style={{ flex: 1 }}>{dock.label}</Text>
          <Text size="xs" fw={600} c="red" data-testid={`scoring-dock-${dock.code}`}>
            {formatDock(dock.amount)}
          </Text>
        </Group>
      ))}
      <Row
        label={`${meta.short} confidence score`}
        value={formatScore(final)}
        note={cutoff !== '' ? cutoff : undefined}
        testId="scoring-final"
        noteTestId="scoring-cutoff"
        strong
      />
    </>
  );
}

// PriorityDerivation is the matrix cell, and there is no arithmetic under it:
// priority stores none. The cell is recomputable from the two bands, which is
// exactly what a reader opening this is being shown. The sort score is
// deliberately absent — it is a key, not a judgement.
function PriorityDerivation({ scoring }: { scoring: Scoring }) {
  const cell = matrixCellWords(scoring.severity_band, scoring.confidence_band);
  if (cell === '') return null;
  return <Sentence testId="priority-cell">{cell}</Sentence>;
}

// --- The two shapes -------------------------------------------------------

// The derivation is MOUNTED on open rather than collapsed, and that is the
// difference between the requirement holding and only looking as though it
// does. A Mantine Collapse animates a height and leaves its children in the
// DOM, so a closed card would still carry every number it is not supposed to
// state -- invisible to a reader, present to a screen reader, and not actually
// absent. Nobody asked for the animation.
//
// The control is an ordinary focusable button, and it is now only ever
// rendered inline on a detail page (#621), so every reader can reach it. It is
// deliberately NOT rendered in a list badge's hover card: that target has
// never been focusable, and a hover card dismisses a control that expands.
function Disclosure({ children }: { children: React.ReactNode }) {
  const [open, { toggle }] = useDisclosure(false);
  return (
    <>
      <UnstyledButton onClick={toggle} data-testid="scoring-disclosure" aria-expanded={open}>
        <Group gap={4} wrap="nowrap">
          {open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          <Text size="xs" c="dimmed" fw={500}>
            {open ? 'Hide the calculation' : 'Show the calculation'}
          </Text>
        </Group>
      </UnstyledButton>
      {/* No height cap: this renders inside a page's Card, which can simply
          grow. The 45vh cap it used to carry existed only to bound how much a
          HOVER card moved when the derivation expanded, and the derivation is
          no longer offered there (#621) -- a page that scrolls a panel inside
          a panel for no reason is worse than one that gets taller. */}
      {open && <Stack gap={6} mt={6}>{children}</Stack>}
    </>
  );
}

// The engine calibration is fetched HERE rather than in ScoringBreakdown,
// because only the cutoff lines inside the derivation read it and those render
// on the detail shape alone. With the hook at the top, opening a
// summary-only hover fired a request for `/api/v1/scoring/engines` whose
// result nothing on that card could use.
function Derivations({ scoring, showSeverity, showConfidence, showPriority }: {
  scoring: Scoring;
  showSeverity: boolean;
  showConfidence: boolean;
  showPriority: boolean;
}) {
  const engines = useScoringEngines();
  const engine = engineFor(engines, scoring.engine_version);
  return (
    <Disclosure>
      {showSeverity && (
        <>
          <Text size="xs" fw={600}>Severity</Text>
          <SeverityDerivation scoring={scoring} engine={engine} />
        </>
      )}
      {showSeverity && showConfidence && <Divider />}
      {showConfidence && (
        <>
          <Text size="xs" fw={600}>Confidence</Text>
          <ConfidenceDerivation scoring={scoring} engine={engine} />
        </>
      )}
      {showPriority && (showSeverity || showConfidence) && <Divider />}
      {showPriority && (
        <>
          <Text size="xs" fw={600}>Priority</Text>
          <PriorityDerivation scoring={scoring} />
        </>
      )}
      <Text size="xs" c="dimmed" data-testid="scoring-engine">
        Scoring engine v{scoring.engine_version}
      </Text>
    </Disclosure>
  );
}

export function ScoringBreakdown({
  scoring,
  axis = 'confidence',
  analysisArea,
  inherited,
}: {
  scoring: Scoring;
  axis?: ScoringAxis;
  /**
   * The finding's analysis-area id, where the caller has one. Only the weight
   * sentence uses it, and only for an area override — the stored scoring block
   * says an area set its own weight but never which area.
   */
  analysisArea?: string;
  /**
   * True for a RECOMMENDATION, whose severity is the highest of the insights
   * it cites rather than a measurement of its own. Its confidence axis is its
   * own, so only the severity half is labelled.
   */
  inherited?: boolean;
}) {
  // A document an earlier engine version scored on the confidence axis alone
  // has no severity half, so the sections that would describe it are skipped
  // rather than rendered against zeroes.
  const hasSeverity = scoring.severity_band != null;
  const hasPriority = scoring.priority_tier != null;

  const all = axis === 'all';
  const showConfidence = axis === 'confidence' || all;
  const showSeverity = (axis === 'severity' || all) && hasSeverity;
  const showPriority = (axis === 'priority' || all) && hasPriority;

  return (
    <Stack gap={6} style={{ minWidth: 260, maxWidth: 420 }}>
      {all && <Text size="sm" fw={600}>How this was scored</Text>}

      {showPriority && <PrioritySummary scoring={scoring} />}
      {showSeverity && (
        <SeveritySummary scoring={scoring} analysisArea={analysisArea} inherited={inherited} />
      )}
      {showConfidence && <ConfidenceSummary scoring={scoring} onDetailPage={all} />}

      {/* The arithmetic, on the detail page only (#621). A hover is read by
          someone deciding what to act on, and everything below is either a
          number or a note about one. Each guard below is unconditional on
          `all` because this whole subtree already is. */}
      {all && (
        <Derivations
          scoring={scoring}
          showSeverity={showSeverity}
          showConfidence={showConfidence}
          showPriority={showPriority}
        />
      )}
    </Stack>
  );
}
