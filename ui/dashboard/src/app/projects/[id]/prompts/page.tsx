'use client';

// Enterprise overlay of the Prompt Editor. Adds a DATASOURCE selector: the
// project-level page only ever edited the primary's prompts (project.prompts),
// but each secondary datasource can have its own domain pack + discovery
// prompts. Selecting a datasource loads/saves ITS prompts — the primary through
// the community /projects/{id}/prompts endpoint (which lazy-seeds), a secondary
// through the enterprise /data-sources/{id}/{whid}/prompts endpoint. On a
// single-warehouse project the selector is hidden and this behaves exactly like
// the community page.

import { CSSProperties, useEffect, useRef, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import {
  ActionIcon, Alert, Anchor, Badge, Button, Card, Divider, Group, Loader, Modal, NavLink, ScrollArea, Select, Stack,
  Switch, Text, TextInput, Title, Tooltip,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertCircle, IconArrowLeft, IconCheck, IconDatabase, IconMessageCircle, IconPlus, IconTrash } from '@tabler/icons-react';
import Shell from '@/components/layout/AppShell';
import { AreaRiskConfig } from '@/components/scoring/AreaRiskConfig';
import { useScoringEngines, engineFor } from '@/components/scoring/useScoringEngines';
import { api, ProjectPrompts, AnalysisAreaConfig } from '@/lib/api';
import { warehousesApi, Warehouse, normId } from '@/lib/warehouses-api';
import { useCategoryWeightOverrides } from '@/lib/insight-scoring-api';
import { useFeatureEnabled } from '@/components/providers/CapabilitiesProvider';
import { usePermissions } from '@/components/PermissionProvider';

// Dynamic import to avoid SSR issues with the markdown editor
const MDEditor = dynamic(() => import('@uiw/react-md-editor'), { ssr: false });

// UI-only display name for this page (nav + titles). The route path (/prompts)
// and all code identifiers stay "prompts"; only what the user reads changes.
const PAGE_TITLE = 'Playbook';

// The detail card is a flex column that fills the master–detail row's height so
// the editor stretches down instead of leaving dead space; editorFillStyle lets
// the MDEditor (height="100%") fill the remaining space under the header/inputs.
//
// It also SCROLLS. The card's fixed parts — an analysis area's header, three
// inputs and two label blocks — come to roughly 400px before the editor gets
// anything, so on a short window, or with anything else sharing the page's
// height, they overflowed a card with no scrollbar: the fields were clipped
// and the editor collapsed toward nothing, because minHeight: 0 let it.
//
// So the editor keeps a floor rather than a zero, and the card scrolls when
// the sum does not fit. On a tall window nothing changes — flex still hands
// the editor everything left over.
const detailCardStyle: CSSProperties = {
  flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto',
};
const editorFillStyle: CSSProperties = { flex: 1, minHeight: 420 };

export default function PromptsPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [prompts, setPrompts] = useState<ProjectPrompts | null>(null);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string>('base_context');
  const [addModalOpen, setAddModalOpen] = useState(false);

  // Datasource dimension.
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [primaryId, setPrimaryId] = useState('');
  const [selectedWhid, setSelectedWhid] = useState('');

  // pristine is the prompts document as it was last loaded or saved. The page
  // edits `prompts` in place and Save writes the whole document, so leaving
  // with unsaved edits, approving a change in the chat, and coming back to
  // Save would overwrite the approved change with this stale copy. Comparing
  // against it is what lets the chat entry point refuse while that is true.
  const pristine = useRef('');
  // The composite capability, not pack-gen alone: editing by chat also needs
  // agentic Ask, and with that off the request reaches the community handler,
  // which knows nothing about surfaces and answers it as an ordinary insights
  // question. A button that quietly does something else is worse than none.
  const { enabled: chatEditEnabled } = useFeatureEnabled('playbook-chat');
  // Saving here, and applying what the chat proposes, both change the
  // Playbook, which the API takes playbook.edit for — so the editing controls
  // and the chat entry point are offered only to a role that holds it.
  const { can, resolved: permissionsResolved } = usePermissions();
  const mayEditPlaybook = permissionsResolved && can('playbook.edit', 'member');
  // The chat is an Ask conversation, whose routes take ask.query.
  const mayEditByChat = mayEditPlaybook && can('ask.query', 'viewer');

  // Monotonic token for datasource-switch fetches: only the latest switch's
  // response may apply, so a slow earlier fetch can't overwrite the prompts of
  // a datasource the user has since moved on from (which Save would then write
  // to the wrong place).
  const reqSeq = useRef(0);

  // The engine's weight contract — the cross-cutting risk category ids and
  // the top of the legal range — from the calibration the API serves rather
  // than restated here. Undefined while it loads or against an older API,
  // which costs those two things and leaves the editor working.
  const engines = useScoringEngines();
  const severityCfg = engineFor(engines, engines?.current_version)?.severity;

  // The category weights that win over the taxonomy's: the deployment
  // default and the project's own (Insight Scoring). A label that ignored
  // them would advertise a weight the scorer does not use. Project-scoped,
  // so the same weights apply whichever datasource is selected above.
  const categoryWeights = useCategoryWeightOverrides(id);

  // New area form
  const [newAreaId, setNewAreaId] = useState('');
  const [newAreaName, setNewAreaName] = useState('');
  const [newAreaDesc, setNewAreaDesc] = useState('');
  const [newAreaKeywords, setNewAreaKeywords] = useState('');

  // fetchPrompts routes to the right endpoint: the primary uses the community
  // prompts endpoint (lazy-seeds from the pack); a secondary uses its own.
  const fetchPrompts = (whid: string, primary: string) =>
    whid === primary ? api.getPrompts(id) : warehousesApi.getPrompts(id, whid);

  useEffect(() => {
    (async () => {
      const seq = ++reqSeq.current;
      try {
        // getProject gates existence; the warehouse list drives the selector.
        const [, list] = await Promise.all([api.getProject(id), warehousesApi.list(id)]);
        const whs = list.warehouses || [];
        const prim = list.primary_warehouse_id || (whs[0] ? normId(whs[0].id) : '');
        // ?datasource= opens on the one the link meant — the change-history
        // page hands back the one it was showing, so a review of a secondary
        // Playbook does not return to the primary's. Anything this project
        // does not have falls back to the primary rather than to nothing.
        const asked = searchParams.get('datasource') || '';
        const want = whs.some(wh => normId(wh.id) === asked) ? asked : prim;
        const pr = await fetchPrompts(want, prim);
        if (reqSeq.current !== seq) return; // superseded by a datasource switch
        setWarehouses(whs);
        setPrimaryId(prim);
        setSelectedWhid(want);
        setPrompts(pr);
        pristine.current = JSON.stringify(pr);
      } catch (e) {
        if (reqSeq.current === seq) setError((e as Error).message);
      } finally {
        if (reqSeq.current === seq) setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const selectDatasource = async (whid: string) => {
    if (!whid || whid === selectedWhid) return;
    const seq = ++reqSeq.current;
    const previous = selectedWhid;
    setSelectedWhid(whid);
    setActiveTab('base_context');
    setSwitching(true);
    try {
      const pr = await fetchPrompts(whid, primaryId);
      if (reqSeq.current === seq) {
        setPrompts(pr); // only apply if still the latest switch
        pristine.current = JSON.stringify(pr);
      }
    } catch (e) {
      if (reqSeq.current === seq) {
        // The switch did not happen, so put the selector back. Save writes the
        // WHOLE document to whatever is selected: leaving the new selection
        // with the old data source's prompts still in the form means one
        // Playbook's areas written onto another's by a single click.
        setSelectedWhid(previous);
        notifications.show({ title: 'Could not load prompts', message: (e as Error).message, color: 'red' });
      }
    } finally {
      if (reqSeq.current === seq) setSwitching(false);
    }
  };

  const handleSave = async () => {
    if (!prompts) return;
    setSaving(true);
    try {
      if (selectedWhid === primaryId) {
        await api.updatePrompts(id, prompts);
      } else {
        await warehousesApi.updatePrompts(id, selectedWhid, prompts);
      }
      pristine.current = JSON.stringify(prompts);
      notifications.show({ title: 'Saved', message: 'Prompts updated', color: 'green' });
    } catch (e: unknown) {
      notifications.show({ title: 'Error', message: (e as Error).message, color: 'red' });
    } finally {
      setSaving(false);
    }
  };

  const updateArea = (areaId: string, updates: Partial<AnalysisAreaConfig>) => {
    if (!prompts) return;
    setPrompts({
      ...prompts,
      analysis_areas: {
        ...prompts.analysis_areas,
        [areaId]: { ...prompts.analysis_areas[areaId], ...updates },
      },
    });
  };

  const addCustomArea = () => {
    if (!prompts || !newAreaId || !newAreaName) return;

    const areaId = newAreaId.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');

    setPrompts({
      ...prompts,
      analysis_areas: {
        ...prompts.analysis_areas,
        [areaId]: {
          name: newAreaName,
          description: newAreaDesc,
          keywords: newAreaKeywords.split(',').map((k) => k.trim()).filter(Boolean),
          prompt: `# ${newAreaName} Analysis\n\nAnalyze the query results and identify insights related to ${newAreaName.toLowerCase()}.\n\n## Required Output Format\n\nRespond with ONLY valid JSON:\n\n\`\`\`json\n{\n  "insights": [\n    {\n      "name": "...",\n      "description": "...",\n      "severity": "high",\n      "affected_count": 0,\n      "risk_score": 0.0,\n      "confidence": 0.0,\n      "indicators": []\n    }\n  ]\n}\n\`\`\`\n\n## Query Results\n\n{{QUERY_RESULTS}}`,
          is_base: false,
          is_custom: true,
          priority: Object.keys(prompts.analysis_areas).length + 1,
          enabled: true,
        },
      },
    });

    setNewAreaId('');
    setNewAreaName('');
    setNewAreaDesc('');
    setNewAreaKeywords('');
    setAddModalOpen(false);
    setActiveTab(areaId);
  };

  const removeArea = (areaId: string) => {
    if (!prompts) return;
    setPrompts({
      ...prompts,
      analysis_areas: Object.fromEntries(
        Object.entries(prompts.analysis_areas).filter(([key]) => key !== areaId),
      ),
    });
  };

  if (loading) return <Shell><Loader /></Shell>;
  if (error) return <Shell><Alert color="red" icon={<IconAlertCircle size={16} />}>{error}</Alert></Shell>;
  if (!prompts) return <Shell><Text>Prompts not found</Text></Shell>;

  const areas = Object.entries(prompts.analysis_areas)
    .sort(([, a], [, b]) => a.priority - b.priority);

  // dirty is "this form has edits that are not saved". Compared against the
  // document as loaded rather than tracked per field, so every edit path —
  // the editors, the switches, the add/remove buttons — counts without each
  // one having to remember to say so.
  const dirty = JSON.stringify(prompts) !== pristine.current;

  const multiWarehouse = warehouses.length > 1;
  const dsOptions = warehouses.map((wh) => {
    const wid = normId(wh.id);
    return { value: wid, label: `${wh.label || wid}${wid === primaryId ? ' (primary)' : ''}` };
  });
  const isSecondary = selectedWhid !== primaryId;

  return (
    <Shell fullWidth>
      <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - var(--db-topbar-height))', margin: '-24px', padding: 24, overflow: 'hidden' }}>
        <Group justify="space-between" mb="md" style={{ flexShrink: 0 }}>
          <Group>
            <Button variant="subtle" leftSection={<IconArrowLeft size={16} />}
              onClick={() => router.push(`/projects/${id}`)}>Back</Button>
            <Title order={2}>{PAGE_TITLE}</Title>
            {/* The change history lives on its own page and is deliberately
                quiet: a subtle link here, and no navigation entry. It is a
                technical record — revisions, diffs, actor subjects — that
                matters when something looks wrong and is noise otherwise. */}
            <Tooltip
              label={dirty
                ? 'Save or discard your edits first — leaving this page re-reads them'
                : 'Every change to this Playbook, what it changed, and an undo'}
            >
              {/* Not a disabled control: leaving with unsaved edits loses
                  them, and the reason has to be readable. A tooltip on a
                  disabled element never opens — the browser swallows the
                  pointer events — so while the form is dirty this is plain
                  text that still answers why. */}
              {dirty ? (
                <Text size="xs" c="dimmed" data-testid="change-history-blocked" style={{ cursor: 'not-allowed' }}>
                  Change history
                </Text>
              ) : (
                <Anchor
                  component="button"
                  type="button"
                  size="xs"
                  c="dimmed"
                  data-testid="change-history-link"
                  onClick={() => router.push(
                    `/projects/${id}/prompts/history?datasource=${encodeURIComponent(selectedWhid)}`,
                  )}
                >
                  Change history
                </Anchor>
              )}
            </Tooltip>
          </Group>
          <Group>
            {/* Edit by chat. The conversation lives on the Ask screen in
                playbook mode — one chat implementation, one chat screen — and
                carries the datasource selected here, so it edits the Playbook
                the user was looking at.

                Refused while this form has unsaved edits: Save writes the
                WHOLE prompts document from in-memory state, so leaving with
                edits, approving a change there, and coming back to Save would
                silently overwrite the approved change with this stale copy.
                One condition on one button is the whole of that hazard, now
                that the chat is not beside this list. */}
            {chatEditEnabled && mayEditByChat && (
              <Tooltip
                label={dirty
                  ? 'Save or discard your edits first — the chat writes to the same Playbook'
                  : 'Describe what to watch and the assistant writes the analysis area'}
              >
                <Button
                  variant="light"
                  leftSection={<IconMessageCircle size={16} />}
                  // data-disabled, not disabled: it reads and styles as
                  // refused but still takes a hover, so the tooltip that says
                  // WHY can open. A tooltip on a truly disabled button never
                  // does, which left the one case needing an explanation as
                  // the one case without one. The click is guarded here
                  // instead.
                  data-disabled={dirty || switching || loading ? true : undefined}
                  data-testid="edit-by-chat"
                  onClick={e => {
                    if (dirty || switching || loading) { e.preventDefault(); return; }
                    router.push(`/projects/${id}/ask?surface=playbook&datasource=${encodeURIComponent(selectedWhid)}`);
                  }}
                >
                  Edit by chat
                </Button>
              </Tooltip>
            )}
            {mayEditPlaybook && (
              <>
                <Button variant="light" leftSection={<IconPlus size={16} />}
                  onClick={() => setAddModalOpen(true)}>Add Analysis Area</Button>
                <Button onClick={handleSave} loading={saving} disabled={switching} leftSection={<IconCheck size={16} />}>
                  Save All
                </Button>
              </>
            )}
          </Group>
        </Group>

        {permissionsResolved && !mayEditPlaybook && (
          <Alert color="gray" mb="md" style={{ flexShrink: 0 }} data-testid="playbook-read-only">
            You can read this playbook. Changing it needs the Change playbooks permission.
          </Alert>
        )}

        {multiWarehouse && (
          <Card withBorder p="md" mb="md" style={{ flexShrink: 0 }}>
            <Group align="flex-end" justify="space-between" wrap="nowrap">
              <Select
                label="Data source"
                description="Each data source has its own playbook prompts. Discovery for a data source uses these."
                leftSection={<IconDatabase size={16} />}
                data={dsOptions}
                value={selectedWhid}
                onChange={(v) => v && selectDatasource(v)}
                allowDeselect={false}
                disabled={switching}
                data-testid="prompts-datasource-select"
                w={360}
              />
              {switching && <Loader size="sm" />}
            </Group>
            {isSecondary && (
              <Text size="xs" c="dimmed" mt="xs">
                Editing this data source&apos;s own prompts. If it has none yet, the primary&apos;s
                prompts are shown as a starting point — saving creates this data source&apos;s own.
              </Text>
            )}
          </Card>
        )}

        {/* Master–detail: sections + analysis areas on the left, the selected
            prompt's editor on the right — fills the remaining height. */}
        <Group align="stretch" gap="lg" wrap="nowrap" style={{ flex: 1, minHeight: 0 }}>
          {/* LEFT — master list, a distinct bordered sidebar. The Discovery
              items + the "Analysis areas" header stay fixed; only the areas
              scroll (ScrollArea shows a scrollbar so it's clearly scrollable). */}
          <Card withBorder p={0} style={{ width: 260, flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
            <Stack gap={2} p="xs" style={{ flexShrink: 0 }}>
              <Text size="xs" fw={700} c="dimmed" tt="uppercase" mb={2} px={6}>Discovery</Text>
              <NavLink label="Base Context" active={activeTab === 'base_context'}
                onClick={() => setActiveTab('base_context')} />
              <NavLink label="Exploration" active={activeTab === 'exploration'}
                onClick={() => setActiveTab('exploration')} />
              <NavLink label="Recommendations" active={activeTab === 'recommendations'}
                onClick={() => setActiveTab('recommendations')} />
            </Stack>

            <Divider />

            <Group justify="space-between" align="center" px="sm" py={8} style={{ flexShrink: 0 }}>
              <Group gap={6}>
                <Text size="xs" fw={700} c="dimmed" tt="uppercase">Analysis areas</Text>
                <Badge size="xs" variant="light" color="gray">{areas.length}</Badge>
              </Group>
              {mayEditPlaybook && (
                <Tooltip label="Add analysis area">
                  <ActionIcon size="sm" variant="subtle" onClick={() => setAddModalOpen(true)}>
                    <IconPlus size={14} />
                  </ActionIcon>
                </Tooltip>
              )}
            </Group>

            <Divider />

            <ScrollArea style={{ flex: 1, minHeight: 0 }} type="auto">
              <Stack gap={2} p="xs">
                {areas.map(([areaId, area]) => (
                  <NavLink key={areaId} label={area.name} active={activeTab === areaId}
                    onClick={() => setActiveTab(areaId)}
                    rightSection={
                      <Group gap={4} wrap="nowrap">
                        {!area.enabled && <Badge size="xs" color="gray">off</Badge>}
                        {area.is_custom && <Badge size="xs" color="violet">custom</Badge>}
                      </Group>
                    } />
                ))}
                {areas.length === 0 && (
                  <Text size="xs" c="dimmed" px="xs" py={4}>No analysis areas yet.</Text>
                )}
              </Stack>
            </ScrollArea>
          </Card>

          {/* RIGHT — detail for the selected item, fills width + height. A
              role without playbook.edit reads it: the fieldset disables every
              control inside, so nothing can be changed that could not be saved. */}
          <fieldset
            disabled={!mayEditPlaybook}
            data-testid="playbook-editor"
            style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', border: 0, padding: 0, margin: 0 }}
          >
            {activeTab === 'base_context' && (
              <Card withBorder p="lg" style={detailCardStyle}>
                <Title order={4} mb="sm">Base Context (Shared)</Title>
                <Text size="xs" c="dimmed" mb="md">
                  This context is prepended to ALL prompts — exploration, analysis, and recommendations.
                  Use it for shared instructions like project profile and previous discovery context.
                  Placeholders: {'{{PROFILE}}'}, {'{{PREVIOUS_CONTEXT}}'}
                </Text>
                <div style={editorFillStyle}>
                  <MDEditor
                    value={prompts.base_context}
                    onChange={(val) => setPrompts({ ...prompts, base_context: val || '' })}
                    height="100%"
                    preview="edit"
                  />
                </div>
              </Card>
            )}

            {activeTab === 'exploration' && (
              <Card withBorder p="lg" style={detailCardStyle}>
                <Title order={4} mb="sm">Exploration System Prompt</Title>
                <Text size="xs" c="dimmed" mb="md">
                  This prompt guides the AI agent during autonomous data exploration.
                  It tells the agent what to look for, how to write queries, and what rules to follow.
                  Base context is automatically prepended.
                </Text>
                <div style={editorFillStyle}>
                  <MDEditor
                    value={prompts.exploration}
                    onChange={(val) => setPrompts({ ...prompts, exploration: val || '' })}
                    height="100%"
                    preview="edit"
                  />
                </div>
              </Card>
            )}

            {activeTab === 'recommendations' && (
              <Card withBorder p="lg" style={detailCardStyle}>
                <Title order={4} mb="sm">Recommendations Prompt</Title>
                <Text size="xs" c="dimmed" mb="md">
                  This prompt generates actionable recommendations from discovered insights.
                </Text>
                <div style={editorFillStyle}>
                  <MDEditor
                    value={prompts.recommendations}
                    onChange={(val) => setPrompts({ ...prompts, recommendations: val || '' })}
                    height="100%"
                    preview="edit"
                  />
                </div>
              </Card>
            )}

            {areas.map(([areaId, area]) => activeTab === areaId && (
              <Card withBorder p="lg" key={areaId} style={detailCardStyle}>
                <Group justify="space-between" mb="md">
                  <div>
                    <Title order={4}>{area.name}</Title>
                    <Text size="xs" c="dimmed">{area.description}</Text>
                  </div>
                  <Group>
                    <Switch label="Enabled" checked={area.enabled}
                      onChange={(e) => updateArea(areaId, { enabled: e.currentTarget.checked })} />
                    {/* A base area can now carry is_custom too — an approved
                        chat change marks the area it touched, which is what
                        the badge has always meant. Removing one from the
                        project's prompts is a different thing entirely, and
                        only ever applied to areas the user created, so the bin
                        stays bound to exactly those. */}
                    {area.is_custom && !area.is_base && (
                      <Tooltip label="Remove custom area">
                        <ActionIcon color="red" variant="light" data-testid="remove-area"
                          onClick={() => { removeArea(areaId); setActiveTab('base_context'); }}>
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Group>

                <Stack gap="sm" mb="md">
                  <TextInput label="Area Name" value={area.name}
                    onChange={(e) => updateArea(areaId, { name: e.target.value })} />
                  <TextInput label="Description" value={area.description}
                    onChange={(e) => updateArea(areaId, { description: e.target.value })} />
                  <TextInput label="Keywords" description="Comma-separated keywords to filter exploration queries"
                    value={area.keywords.join(', ')}
                    onChange={(e) => updateArea(areaId, {
                      keywords: e.target.value.split(',').map((k) => k.trim()).filter(Boolean),
                    })} />
                  {/* What kind of risk a finding here is, and what that is
                      worth. On this page it lands INSIDE the datasource
                      selector above, which is what makes the per-warehouse
                      half of the configuration reachable: the taxonomy and
                      the area mappings are warehouse-scoped (each datasource
                      can be bound to a different pack), while a category's
                      weight is project-wide. Selecting a datasource and
                      editing an area here edits that datasource's copy. */}
                  <AreaRiskConfig
                    area={area}
                    taxonomy={prompts.risk_taxonomy}
                    globalCategories={severityCfg?.global_risk_categories}
                    maxWeight={severityCfg?.max_weight}
                    categoryWeights={categoryWeights ?? undefined}
                    onChange={(updates) => updateArea(areaId, updates)}
                  />
                  {categoryWeights === null && (
                    <Text size="xs" c="orange" data-testid="area-overrides-unavailable">
                      Insight Scoring weights could not be read; the weights shown are the pack&apos;s own.
                    </Text>
                  )}
                  {categoryWeights === undefined && (
                    <Text size="xs" c="dimmed" data-testid="area-overrides-loading">
                      Loading Insight Scoring weights; until then the weights shown are the pack&apos;s own.
                    </Text>
                  )}
                </Stack>

                <Text size="sm" fw={600} mb="xs">Analysis Prompt</Text>
                <Text size="xs" c="dimmed" mb="sm">
                  Placeholders: {'{{DATASET}}'}, {'{{QUERY_RESULTS}}'}, {'{{TOTAL_QUERIES}}'}. Base context (profile + previous context) is prepended automatically.
                </Text>
                <div style={editorFillStyle}>
                  <MDEditor
                    value={area.prompt}
                    onChange={(val) => updateArea(areaId, { prompt: val || '' })}
                    height="100%"
                    preview="edit"
                  />
                </div>
              </Card>
            ))}
          </fieldset>
        </Group>
      </div>

      {/* Add Custom Area Modal */}
      <Modal opened={addModalOpen} onClose={() => setAddModalOpen(false)} title="Add Custom Analysis Area">
        <Stack>
          <TextInput label="Area ID" description="Unique identifier (lowercase, no spaces)"
            placeholder="cart_abandonment" value={newAreaId}
            onChange={(e) => setNewAreaId(e.target.value)} required />
          <TextInput label="Display Name" placeholder="Cart Abandonment"
            value={newAreaName} onChange={(e) => setNewAreaName(e.target.value)} required />
          <TextInput label="Description" placeholder="Identify why shoppers abandon their carts"
            value={newAreaDesc} onChange={(e) => setNewAreaDesc(e.target.value)} />
          <TextInput label="Keywords" description="Comma-separated keywords for filtering queries"
            placeholder="cart, checkout, abandon, drop-off"
            value={newAreaKeywords} onChange={(e) => setNewAreaKeywords(e.target.value)} />
          <Button onClick={addCustomArea} disabled={!newAreaId || !newAreaName}>
            Add Area
          </Button>
        </Stack>
      </Modal>
    </Shell>
  );
}
