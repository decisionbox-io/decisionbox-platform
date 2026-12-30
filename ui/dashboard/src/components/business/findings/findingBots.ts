'use client';

// The bot a finding is from (Eren, 25 Dec: "show the bot information for each
// findings (just like the home feed view). Use the bot character and name").
// A finding's bot is the project's Team Bot for its topic: one per analysis
// area, so an insight's area names it, and a recommendation's is the area of
// the insights it came from. No bots, or no Team Bot for that topic: none.

import { useMemo } from 'react';
import { useBusiness } from '@/components/business/BusinessProvider';
import { useTeamBots } from '@/components/business/bots/useBots';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { resolveRecommendationArea, type BusinessFinding } from '@/lib/business/finding';
import type { BotColor, BotShape, TeamList } from '@/lib/bots-api';

/** What a card shows of its bot: the face and the name. */
export interface FindingBot {
  name: string;
  color: BotColor;
  shape: BotShape;
}

export type BotOf = (finding: BusinessFinding) => FindingBot | undefined;

/** The lookup, for a screen that already reads the Team Bots and the insights. */
export function findingBotLookup(team: TeamList | null, insightsById: Map<string, BusinessFinding>): BotOf {
  const byArea = new Map((team?.team ?? []).map((t) => [t.area_id, t]));
  return (finding) => {
    const area = finding.analysisArea ?? (finding.kind === 'recommendation' ? resolveRecommendationArea(finding, insightsById) : undefined);
    const bot = area ? byArea.get(area) : undefined;
    return bot ? { name: bot.name, color: bot.color, shape: bot.shape } : undefined;
  };
}

/** The same, for a screen that does not. */
export function useFindingBots(projectId: string | null | undefined): BotOf {
  const { enabled } = useFeatureEnabled('bots');
  const team = useTeamBots(projectId, enabled);
  const { insights } = useBusiness();
  const insightsById = useMemo(() => new Map(insights.findings.map((f) => [f.id, f])), [insights.findings]);
  return useMemo(() => findingBotLookup(team, insightsById), [team, insightsById]);
}
