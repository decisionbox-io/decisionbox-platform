'use client';

// One insight or recommendation, written for a business reader (#519).
//
// The order is the point, and it is the mobile client's
// (`features/findings/finding_detail_screen.dart`): what it is and how urgent
// (the hero), what it would change (the expected effect), what it means (the
// write-up), what to do (the steps), what it connects to (related insights),
// and whether it was checked against the data — then one obvious next move,
// "Ask about this".
//
// READ-ONLY, with one exception. The verdict is shown as a badge — the
// claim-by-claim table belongs to the operator's view, not to a reader
// deciding what to do — and nothing here rates or edits a finding. The writes
// are the reader's own shelf (the bookmark, and the read mark set on open)
// and, where nothing has checked a finding at all, asking for that check:
// requested by the people who use this view, because a verdict is the
// difference between acting on a number and trusting it.

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { usePermissions } from '@/components/PermissionProvider';
import { useBusiness } from '@/components/business/BusinessProvider';
import FeedbackCard from '@/components/business/findings/FeedbackCard';
import SaveToList from '@/components/business/findings/SaveToList';
import { useSuggestedQuestions } from '@/components/business/findings/SuggestedQuestions';
import { useChatDock } from '@/components/business/chat/ChatDock';
import { BotAvatar } from '@/components/business/bots/BotAvatar';
import { usePersonalOrder, useTeamBots } from '@/components/business/bots/useBots';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { resolveValidationStatus } from '@/components/validation/InsightValidationBadge';
import { statusMeta } from '@/components/validation/statusMeta';
import { priorityStyle, severityStyle } from '@/components/business/findings/severity';
import {
  ContentWidth,
  EmptyState,
  LoadingBlocks,
  MetaLine,
  NoProjectSelected,
  SectionLabel,
} from '@/components/business/kit';
import { businessRoutes } from '@/lib/business/routes';
import { LEGACY_MARK, legacyNote, scoringChips } from '@/lib/business/scoring';
import {
  byPriority,
  byRanking,
  displayHeadline,
  evidenceWord,
  readingOrder,
  findingBody,
  impactSummary,
  kindPlural,
  kindSingular,
  resolveRecommendationArea,
  type BusinessFinding,
  type FindingKind,
} from '@/lib/business/finding';
import {
  filterQuery,
  matchesFilter,
  readFindingFilter,
  type FindingFilter,
} from '@/lib/business/finding-filter';
import { label as toLabel, shortDate } from '@/lib/business/format';
import { errorMessage, fetchFinding } from '@/lib/business/findings-api';
import { hasVerdict, useFindingCheck } from '@/components/business/findings/useFindingCheck';
import { markRead, useReadSet } from '@/lib/readState';
import { rememberLastOpened } from '@/lib/business/last-read';
import Markdown from '@/components/common/Markdown';
import FullViewSwitch from '@/components/business/FullViewSwitch';

export default function FindingDetail({
  kind,
  findingId,
}: {
  kind: FindingKind;
  findingId: string;
}) {
  const { projectId } = useBusiness();
  // Split for the same reason the list is: nothing scoped to a project may
  // run before there is one — the read-mark store would otherwise ask for
  // /projects//reads, which is a 500.
  if (!projectId) {
    return <NoProjectSelected>Pick a project from the sidebar to open its findings.</NoProjectSelected>;
  }
  // Keyed on the project: switching projects remounts the body rather than
  // leaving the previous project's finding on screen while the bookmark and
  // read controls below it have already moved to the new one.
  return <FindingDetailBody key={projectId} kind={kind} findingId={findingId} projectId={projectId} />;
}

function FindingDetailBody({
  kind,
  findingId,
  projectId,
}: {
  kind: FindingKind;
  findingId: string;
  projectId: string;
}) {
  const { insights, recommendations, project } = useBusiness();
  const { can, hasRole, resolved: rolesResolved } = usePermissions();
  // Every write this screen keeps — the rating, the bookmark, the read
  // mark, asking for a check — is a member's on the API side. Unresolved
  // is "not yet known", and the provider answers admin where nobody signs
  // in at all.
  const mayWrite = rolesResolved && hasRole('member');
  const loadedSet = kind === 'insight' ? insights : recommendations;

  // The list endpoints return the full documents, so a finding opened from a
  // list needs no second request. The fetch below is for a direct link.
  const fromList = useMemo(
    () => loadedSet.findings.find((f) => f.id === findingId) ?? null,
    [loadedSet.findings, findingId],
  );
  const [fetched, setFetched] = useState<BusinessFinding | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Related insights read by id because they are not in the loaded pages.
  const [fetchedRelated, setFetchedRelated] = useState<Record<string, BusinessFinding>>({});
  const finding = fromList ?? fetched;

  useEffect(() => {
    if (fromList) return;
    let cancelled = false;
    fetchFinding(projectId, kind, findingId)
      .then((doc) => {
        if (!cancelled) setFetched(doc);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, kind, findingId, fromList]);

  // Opening a finding is reading it. One of the two writes this view keeps,
  // because it is the reader's own shelf and not a change to the project.
  //
  // Attempted ONCE per finding. markRead rolls its optimistic mark back when
  // the server refuses, which publishes a new read set — and an effect that
  // watched the set would see the mark missing again and re-post. Against a
  // failing endpoint that is hundreds of requests a second.
  const readSet = useReadSet(projectId, kind);
  const markedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!finding) return;
    // A read mark is a write like the others: `POST /projects/{id}/reads`
    // is a member's and the GET is a viewer's. Posting it anyway cost a
    // 403 on every finding a viewer opened — and the store rolls the mark
    // back when it fails, so nothing was gained by asking.
    if (!mayWrite) return;
    // (A mark made while the shared store's own first read is still in
    // flight is overwritten when that read lands — the store replaces its
    // set rather than merging. The server has the mark, so a reload is
    // right; until then the lists show the finding unread.
    // decisionbox-platform#612, and the full view has it too.)
    const key = `${projectId}:${kind}:${finding.id}`;
    if (markedRef.current === key) return;
    markedRef.current = key;
    if (readSet.has(finding.id)) return;
    void markRead(projectId, kind, finding.id);
    // readSet is deliberately NOT a dependency: it changes when the mark
    // lands and when it rolls back, and neither is a reason to try again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, kind, finding, mayWrite]);

  // What the finding's own document says about having been checked. A
  // skipped or disabled status is a stamp rather than a verdict, and
  // `hasVerdict` is where that line is drawn for every part of this screen.
  const noVerdict = !hasVerdict(finding?.validation);
  // The check, and the verdict it produces. Declared with the other hooks:
  // the screen returns early while the finding is still being read.
  const check = useFindingCheck({
    kind,
    findingId,
    discoveryId: finding?.discoveryId,
    validation: noVerdict ? undefined : finding?.validation,
  });
  // Asking for a check is a write on the project, and the server takes it
  // from a member, on a project that has validation switched on. Offering it
  // to a reader it will refuse is an invitation to a 403.
  //
  // Both facts have to have ARRIVED. `usePermissions` reports admin while
  // /me is still in flight (the no-auth default, so a deployment without
  // identity is never locked out of its own dashboard), and the project is
  // null until the list resolves — so without these two the button flashes
  // up for a viewer, and on a project with validation switched off.
  // Rating a finding is the feedback.give permission — every role by
  // default (platform#609): it is the reader reacting to a finding, not
  // changing anything about the project, and the record is keyed on whoever
  // wrote it. Most people who read this view ARE viewers. A role the org has
  // taken it from gets no card the server would refuse.
  const mayRate = Boolean(finding?.discoveryId) && rolesResolved && can('feedback.give', 'viewer');
  // Asking for a check is the discovery.run permission on the API side.
  const mayCheck = Boolean(finding?.discoveryId)
    && rolesResolved && can('discovery.run', 'member')
    && project != null
    && project.validation_enabled !== false
    // A self-hosted project whose models have never been reviewed is refused
    // by the same precondition that gates a discovery run and Ask — the
    // server answers 412, and this is the flag it sets to say so.
    && project.llm_config_required !== true;

  // Every loaded insight by id: a recommendation's evidence, and the area it
  // inherits from it.
  const insightsById = useMemo(
    () => new Map(insights.findings.map((f) => [f.id, f])),
    [insights.findings],
  );

  // The list this finding sits in, in the order the list shows it — so
  // Previous and Next move the way the cards do, and the reader can work
  // through what needs attention without going back to the list each time.
  //
  // THE LIST, not the project: a card opened from a list filtered to the
  // critical insights carries that filter on its link, and stepping from it
  // stays inside it. Otherwise Next walks out of the filter and "4 of 50"
  // counts a list the reader is not looking at.
  const params = useSearchParams();
  const filter = useMemo<FindingFilter>(() => readFindingFilter(params), [params]);
  const { enabled: botsOn } = useFeatureEnabled('bots');
  const order = usePersonalOrder(projectId, botsOn);
  const team = useTeamBots(projectId, botsOn);
  // The list's filter and, when it was in priority order, that too.
  const filterCarry = filterQuery(filter);
  const carry =
    params.get('sort') === 'priority' ? `${filterCarry}${filterCarry ? '&' : '?'}sort=priority` : filterCarry;
  // The discovery a mapped full-view link named, kept for the one case
  // where this screen cannot show the finding at all (see the error card).
  const fromRun = params.get('run');
  const ordered = useMemo(() => {
    const set = kind === 'insight' ? insights.findings : recommendations.findings;
    // A recommendation's area is its insights' area, so the area filter needs
    // them resolved first — the same thing the list does before it filters.
    const withAreas =
      kind === 'insight'
        ? set
        : set.map((f) => ({ ...f, analysisArea: resolveRecommendationArea(f, insightsById) }));
    // A finding the filter does not match is NOT in the sequence, including
    // the one being read. That costs one case: a check re-scores what it
    // validated, so a recommendation opened from an Investigate list can be
    // promoted to Act now while the reader is on it, and Previous and Next
    // go quiet until they return to the list. Splicing it back in was tried
    // and is worse — the same branch then invents a sequence for a finding
    // opened by a filtered LINK, which was never in that list and has no
    // place in it, and that case is the common one. Keeping the reader's
    // place properly means remembering the sequence they opened from, which
    // is a larger change than this buys.
    // In the list's reading order (FindingsList): ranked, filtered, then
    // grouped — with the reader's own picks and topics first unless the list
    // was put in priority order.
    const ranked = withAreas
      .filter((f) => matchesFilter(f, filter))
      .sort(kind === 'insight' ? byRanking : byPriority);
    if (params.get('sort') === 'priority') return readingOrder(ranked);
    const picks = kind === 'insight' ? order?.insight_ids : order?.recommendation_ids;
    const mine = new Set((team?.team ?? []).filter((t) => t.mine).map((t) => t.area_id));
    return readingOrder(ranked, picks, mine);
  }, [kind, insights.findings, recommendations.findings, insightsById, filter, params, order, team]);
  const position = ordered.findIndex((f) => f.id === findingId);
  const previous = position > 0 ? ordered[position - 1] : null;
  const next = position >= 0 && position < ordered.length - 1 ? ordered[position + 1] : null;

  // Where the reader was, for the list to mark when they go back.
  useEffect(() => {
    rememberLastOpened(projectId, kind, findingId);
  }, [projectId, kind, findingId]);

  // The insights a recommendation cites that the loaded pages do not hold.
  // Read by id rather than dropped: the list pages at 50, and a
  // recommendation whose evidence is older than that would otherwise show no
  // evidence at all.
  const wanted = finding?.relatedInsightIds ?? [];
  const missingIds = wanted
    .filter((id) => !insightsById.has(id) && !fetchedRelated[id])
    .join(',');
  useEffect(() => {
    if (!missingIds) return;
    let cancelled = false;
    Promise.all(
      missingIds.split(',').map((id) =>
        fetchFinding(projectId, 'insight', id)
          .then((doc) => [id, doc] as const)
          // One that cannot be read is simply not shown; the rest still are.
          .catch(() => null),
      ),
    ).then((pairs) => {
      if (cancelled) return;
      const found = pairs.filter((pair): pair is readonly [string, BusinessFinding] => pair !== null);
      if (found.length === 0) return;
      setFetchedRelated((current) => ({
        ...current,
        ...Object.fromEntries(found),
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [missingIds, projectId]);

  // The chat bar under the page asks about this finding, starting from its
  // suggested questions, and names it above the box as the full view does.
  const suggestions = useSuggestedQuestions(projectId, kind, findingId);
  const router = useRouter();
  useChatDock({
    placeholder: `Ask about this ${kindSingular(kind).toLowerCase()}`,
    suggestions: suggestions ?? [],
    about: finding ? { kind, title: displayHeadline(finding) } : undefined,
    onAsk: (question) => router.push(businessRoutes.askAbout({ type: kind, id: findingId, question, projectId })),
    openChat: () => router.push(businessRoutes.askAbout({ type: kind, id: findingId, projectId })),
  });

  if (error && !finding) {
    // A link that named the run it came from can still be opened in the
    // full view: a discovery writes its findings into the run first and
    // into the standalone collections second, and only the first of those
    // is guaranteed. So the way out is the address the reader was
    // originally sent, not just the way back.
    const inRun = fromRun
      ? `/projects/${projectId}/discoveries/${fromRun}/${kind === 'insight' ? 'insights' : 'recommendations'}/${findingId}`
      : null;
    return (
      <ContentWidth>
        <EmptyState
          title={`Could not open this ${kindSingular(kind).toLowerCase()}`}
          description={error}
          action={
            inRun ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center' }}>
                <BackLink kind={kind} carry={carry} />
                <span style={{ maxWidth: 280 }} data-testid="b-detail-open-in-full">
                  <FullViewSwitch to={inRun} label="Open it in the full view" variant="primary" />
                </span>
              </div>
            ) : (
              <BackLink kind={kind} carry={carry} />
            )
          }
          testId="b-detail-error"
        />
      </ContentWidth>
    );
  }

  if (!finding) {
    return (
      <ContentWidth>
        <LoadingBlocks rows={3} height={110} />
      </ContentWidth>
    );
  }

  const style =
    kind === 'insight' ? severityStyle(finding.severity) : priorityStyle(finding.priority);
  const area =
    finding.analysisArea ?? (kind === 'recommendation' ? resolveRecommendationArea(finding, insightsById) : undefined);
  // What the engine graded, in its own words. Empty for a document written
  // before the scorer, which is the only thing that still falls back to the
  // analysis model's severity word.
  // THE GRADE COMES BACK WITH THE VERDICT. A check re-scores the document it
  // validated — the confidence axis is derived from the verdict that just
  // changed, and the priority tier is the matrix over it — and writes both
  // onto the copy embedded in the run. Read the verdict from there and the
  // grade from the standalone document, and the page says "Rejected" beside
  // the Act now the old verdict earned. One record, both facts.
  const axes = scoringChips(check.scoring ?? finding.scoring, {
    inherited: kind === 'recommendation',
    // The area, for the weight sentence — and only for an INSIGHT, which
    // measured its own severity in its own area. A recommendation's band is
    // inherited from the most severe insight it cites, and `area` here is
    // resolved from the first citation that happens to be loaded; naming it
    // would attribute an override to an area that may not be the one it was
    // applied in. Without a name the sentence says "this analysis area",
    // which is vague where it cannot be exact, and a category weight still
    // names its category off the document.
    analysisArea: kind === 'insight' ? area : undefined,
  });
  // Whether the model's own severity word still has a job. The test is the
  // derived BAND, not "was anything graded": an earlier engine version
  // scored confidence alone, and such a document still carries the word —
  // dropping it would leave its page saying less than its card does.
  const derivedSeverity = axes.some((chip) => chip.axis === 'Severity');
  const impact = impactSummary(finding.expectedImpact);
  const body = findingBody(finding);
  // The verdict as the whole screen sees it: the finding's own, or the one a
  // check wrote into the run after this document was denormalised. Resolved
  // through the dashboard's taxonomy so a verdict reads the same in both
  // views; `unverified` is "nothing has looked", which the hero says with
  // the check action rather than with a pill.
  const shownValidation = check.validation ?? finding.validation;
  const resolvedStatus = resolveValidationStatus(shownValidation);
  const verdictStatus = shownValidation && resolvedStatus !== 'unverified' ? resolvedStatus : null;
  const verdictMeta = statusMeta(verdictStatus ?? undefined);
  // Who found it: the project's Team Bot for its topic, where there is one.
  const areaBot = area ? team?.team.find((t) => t.available && t.area_id === area) : undefined;
  const byline = areaBot
    ? {
        name: areaBot.name,
        color: areaBot.color,
        shape: areaBot.shape,
        href: areaBot.bot_id ? businessRoutes.bot(areaBot.bot_id, projectId) : businessRoutes.teamBot(areaBot.area_id, projectId),
      }
    : null;
  const related = finding.relatedInsightIds
    .map((id) => insightsById.get(id) ?? fetchedRelated[id])
    .filter((f): f is BusinessFinding => Boolean(f));

  const facts = [
    area ? toLabel(area) : null,
    ...(!derivedSeverity
      ? [<span key="legacy" title={legacyNote(kind)} data-testid="b-detail-legacy-word">{`${style.label} ${LEGACY_MARK}`}</span>]
      : []),
    ...axes.map((chip) => (
      <span key={chip.axis} data-testid={`b-detail-${chip.axis.toLowerCase()}`}>
        {chip.axis === 'Priority' ? chip.value : `${chip.axis} ${chip.value.toLowerCase()}`}
      </span>
    )),
    axes.length === 0 && finding.confidence !== undefined && finding.confidence > 0
      ? `${Math.round(normalise(finding.confidence) * 100)}% confidence`
      : null,
    finding.observedAt ? shortDate(finding.observedAt) : null,
    verdictStatus ? (
      <span key="verdict" title={verdictMeta.tagline} data-testid="b-detail-verdict">{verdictMeta.label}</span>
    ) : null,
    check.phase === 'running' ? <span key="checking" data-testid="b-detail-checking">Being checked</span> : null,
  ];
  // The recommendations written from this insight: the next step.
  const nextSteps =
    kind === 'insight' ? recommendations.findings.filter((r) => r.relatedInsightIds.includes(finding.id)) : [];
  // Two columns only for an insight with something to put beside it.
  const besideBody = kind === 'insight' && Boolean(body) && (Boolean(finding.targetSegment) || nextSteps.length > 0 || related.length > 0);

  return (
    <ContentWidth>
      <div data-testid="b-finding-detail">
        <div style={{ display: 'flex', alignItems: 'center', gap: 20, flexWrap: 'wrap', fontSize: 14, marginBottom: 32 }}>
          <BackLink kind={kind} carry={carry} />
          {position >= 0 && ordered.length > 1 && (
            <span style={{ display: 'flex', alignItems: 'center', gap: 20, marginLeft: 'auto' }}>
              <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
                {position + 1} of {ordered.length}
              </span>
              <StepLink to={previous} kind={kind} carry={carry} projectId={projectId} direction="previous" label="Previous" />
              <StepLink to={next} kind={kind} carry={carry} projectId={projectId} direction="next" label="Next →" />
            </span>
          )}
        </div>

        {byline && (
          <Link href={byline.href} className="dbx-b-quiet" data-testid="b-detail-byline"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 14, fontWeight: 600, color: 'var(--dbx-text-primary)', textDecoration: 'none' }}>
            <BotAvatar name={byline.name} color={byline.color} shape={byline.shape} size={32} team />
            {byline.name}
          </Link>
        )}
        <h1 className="dbx-b-title" style={{ margin: byline ? '12px 0 0' : 0, fontSize: 32, lineHeight: '40px', fontWeight: 700, letterSpacing: '-0.025em', color: 'var(--dbx-text-primary)' }}>
          {displayHeadline(finding)}
        </h1>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px 20px', flexWrap: 'wrap', marginTop: 10 }}>
          <MetaLine parts={facts} testId="b-detail-meta" style={{ fontSize: 12, lineHeight: '16px' }} />
          {/* Nothing has checked it and the server would take the request:
              one quiet action beside the facts it would add to. */}
          {(check.phase === 'unchecked' || check.phase === 'failed') && mayCheck && (
            <TextAction onClick={check.start} busy={check.starting} testId="b-detail-run-validation"
              label={check.starting ? 'Starting…' : check.phase === 'failed' ? 'Check again' : 'Check it against the data'} />
          )}
          {check.phase === 'stalled' && (
            <TextAction onClick={check.recheckStatus} busy={false} testId="b-detail-recheck-status" label="Look again" />
          )}
        </div>
        {(check.error || (check.phase === 'failed' && check.failure) || check.phase === 'stalled') && (
          <p data-testid="b-detail-check-note" style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
            {check.error
              || (check.phase === 'stalled'
                ? 'Its check status could not be read just now.'
                : check.failure || 'The last check stopped before it reached a verdict.')}
          </p>
        )}
        {finding.duplicateOf && (
          <p data-testid="b-detail-trust" style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>
            The learning session judged this to repeat something it had already reported. The judgement is a similarity score, and it can be wrong.
          </p>
        )}

        {/* The order (Can, 22 Dec): what it is, what to do, who it affects,
            then what it would change. An insight on a wide screen puts who
            it affects and what to do next beside its write-up, in the room
            the write-up's line length leaves (Can, 22 Dec). */}
        <div className={besideBody ? 'dbx-b-detail-cols' : undefined} data-testid="b-detail-cols">
        <div className="dbx-b-detail-main">
        {/* The finding's own write-up, exactly as the playbook wrote it,
            under its own headings. */}
        {body && (
          // The whole write-up in one panel, starting at its first block.
          <div data-testid="b-detail-body" className="dbx-b-prose dbx-b-panel" style={{ marginTop: 32 }}>
            {/* The dashboard's renderer colours its own text with the full
                view's tokens; `dbx-b-embed` maps them onto this view's. */}
            <Markdown className="dbx-b-embed">{body}</Markdown>
          </div>
        )}

        {finding.actions.length > 0 && (
          <Section title="What to do" testId="b-detail-actions">
            <ol data-testid="b-detail-steps" style={{ margin: 0, paddingLeft: 22, color: 'var(--dbx-text-secondary)', fontSize: 15, lineHeight: '24.375px' }}>
              {finding.actions.map((action, index) => (
                <li key={index} style={{ paddingLeft: 6, margin: index === 0 ? '0 0 8px' : '8px 0', maxWidth: '74ch' }}>{action}</li>
              ))}
            </ol>
          </Section>
        )}

        {kind === 'recommendation' && finding.targetSegment && (
          <Section title="Who it affects" testId="b-detail-segment">
            <p style={paragraph}>
              {finding.targetSegment}
            </p>
            {finding.segmentSize ? (
              <p style={{ ...paragraph, marginTop: 4, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>Segment size {finding.segmentSize}</p>
            ) : null}
          </Section>
        )}

        {/* What it would change, for a recommendation. */}
        {kind === 'recommendation' && (impact || finding.expectedImpact?.reasoning) && (
          <Section title="Expected impact" testId="b-detail-impact">
            {/* The playbook's own three fields: what improves, in what, and why. */}
            {finding.expectedImpact?.estimatedImprovement && (
              <p style={{ ...paragraph, color: 'var(--dbx-text-primary)' }}>{finding.expectedImpact.estimatedImprovement}</p>
            )}
            {finding.expectedImpact?.metric && (
              <p style={{ ...paragraph, marginTop: 4, fontSize: 12, color: 'var(--dbx-text-tertiary)' }}>{finding.expectedImpact.metric}</p>
            )}
            {finding.expectedImpact?.reasoning && (
              <p style={{ ...paragraph, marginTop: 8 }}>{finding.expectedImpact.reasoning}</p>
            )}
          </Section>
        )}
        </div>
        <div className="dbx-b-detail-side" data-testid="b-detail-side">
        {kind === 'insight' && finding.targetSegment && (
          <Section title="Who it affects" testId="b-detail-segment">
            <p style={paragraph}>{finding.targetSegment}</p>
          </Section>
        )}

        {nextSteps.length > 0 && (
          <section data-testid="b-detail-next-step" style={{ marginTop: 32 }}>
            <SectionLabel>What to do next</SectionLabel>
            <div className="dbx-b-panel dbx-b-rows">
              {nextSteps.map((rec) => (
                <div key={rec.id} style={{ padding: '12px 16px' }}>
                  <p style={{ ...paragraph, fontSize: 15, lineHeight: '22px', fontWeight: 600, color: 'var(--dbx-text-primary)' }}>{displayHeadline(rec)}</p>
                  <Link href={businessRoutes.recommendation(rec.id, projectId)} className="dbx-b-btn dbx-b-btn-link" style={{ marginTop: 6, fontSize: 14 }}>
                    View recommendation →
                  </Link>
                </div>
              ))}
            </div>
          </section>
        )}

        {related.length > 0 && (
          <section data-testid="b-detail-related" style={{ marginTop: 32 }}>
            <SectionLabel>What it comes from</SectionLabel>
            <div className="dbx-b-panel dbx-b-rows">
            {related.map((item) => (
              <div key={item.id} style={{ padding: '12px 16px' }}>
                <Link href={businessRoutes.insight(item.id, projectId)} className="dbx-b-link" style={{ fontSize: 15, lineHeight: '22px' }}>
                  {displayHeadline(item)}
                </Link>
                <MetaLine
                  style={{ marginTop: 4, fontSize: 12, lineHeight: '16px' }}
                  parts={[
                    item.analysisArea ? toLabel(item.analysisArea) : null,
                    item.severity ? `Severity ${String(item.severity).toLowerCase()}` : null,
                    evidenceWord(item) !== 'Not checked' ? evidenceWord(item) : null,
                  ]}
                />
              </div>
            ))}
            </div>
          </section>
        )}
        </div>
        </div>

        {/* Keeping it, and what the reader made of it. Both are writes,
            offered where the server takes them. */}
        {((mayWrite && finding.discoveryId) || (mayRate && finding.discoveryId)) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginTop: 32 }}>
            {/* Saving to a list is still a member's write — every list
                route but the reads requires one. Rating is feedback.give,
                every role by default (platform#609). */}
            {mayWrite && finding.discoveryId && (
              <SaveToList projectId={projectId} discoveryId={finding.discoveryId} kind={kind} findingId={finding.id} />
            )}
            {mayRate && finding.discoveryId && (
              <FeedbackCard projectId={projectId} discoveryId={finding.discoveryId} kind={kind} findingId={finding.id} />
            )}
          </div>
        )}
      </div>
    </ContentWidth>
  );
}

const paragraph: React.CSSProperties = {
  margin: 0,
  maxWidth: '74ch',
  fontSize: 15,
  lineHeight: '24.375px',
  color: 'var(--dbx-text-secondary)',
};

/** A titled part of the page: a heading and what is under it. */
function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    // The portal's section: its eyebrow, then a panel.
    <section data-testid={testId} style={{ marginTop: 32 }}>
      <SectionLabel>{title}</SectionLabel>
      <div className="dbx-b-panel">{children}</div>
    </section>
  );
}

/** A small action in a line of text. */
function TextAction({
  label,
  onClick,
  busy,
  testId,
}: {
  label: string;
  onClick: () => void;
  busy: boolean;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      data-testid={testId}
      className="dbx-b-btn dbx-b-btn-link"
      style={{ fontSize: 12, lineHeight: '16px', cursor: busy ? 'progress' : 'pointer' }}
    >
      {label}
    </button>
  );
}

/**
 * One step through the list, in the list's own order. Rendered disabled at
 * the ends rather than hidden, so the control does not move under the
 * pointer as the reader works along the list.
 */
function StepLink({
  to,
  kind,
  carry,
  direction,
  label,
  projectId,
}: {
  to: BusinessFinding | null;
  kind: FindingKind;
  /** The list's filter, so stepping stays inside the list being read. */
  carry: string;
  /** On the link, like every other address that names one finding. */
  projectId: string;
  direction: 'previous' | 'next';
  label: string;
}) {
  const style: React.CSSProperties = {
    textDecoration: 'none',
    color: to ? 'var(--dbx-link)' : 'var(--dbx-text-tertiary)',
    fontWeight: 600,
    opacity: to ? 1 : 0.55,
  };
  if (!to) {
    return (
      <span style={style} aria-disabled data-testid={`b-detail-${direction}-end`}>
        {label}
      </span>
    );
  }
  return (
    <Link
      href={
        (kind === 'insight'
          ? businessRoutes.insight(to.id, projectId)
          : businessRoutes.recommendation(to.id, projectId))
        + (carry ? `&${carry.slice(1)}` : '')
      }
      title={displayHeadline(to)}
      data-testid={`b-detail-${direction}`}
      className="dbx-b-quiet"
      style={style}
    >
      {label}
    </Link>
  );
}

function BackLink({ kind, carry }: { kind: FindingKind; carry: string }) {
  return (
    <Link
      // Carrying the filter back, so "All insights" from a filtered list
      // returns to that list rather than to the whole project.
      href={(kind === 'insight' ? businessRoutes.insights : businessRoutes.recommendations) + carry}
      className="dbx-b-back"
    >
      <span aria-hidden style={{ fontSize: 16, lineHeight: 1 }}>‹</span>
      All {kindPlural(kind).toLowerCase()}
    </Link>
  );
}

/**
 * Confidence arrives as either a fraction or a percentage depending on how old
 * the document is, so it is normalised before it is rendered as one.
 */
function normalise(confidence: number): number {
  return confidence > 1 ? confidence / 100 : confidence;
}
