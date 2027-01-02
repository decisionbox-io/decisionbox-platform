/**
 * Where a full-dashboard route leads in business mode (#519).
 *
 * One row per mirrored route, because this table is the contract both gates
 * share — the middleware, which redirects before anything renders, and the
 * full view's shell, which is the gate on cloud. A route the table gets wrong
 * either dead-ends a reader or lets them into a page the business view does
 * not serve.
 */

import { businessDestination, businessRoutes, fullViewPathOfSettings, isBusinessPath } from '@/lib/business/routes';

const PROJECT = '6a8f4e5c3ac07d0f268a2bc1';
const RUN = '6b1f4e5c3ac07d0f268a2999';
const FINDING = '6c2f4e5c3ac07d0f268a2111';

describe('businessDestination — the mirrored routes', () => {
  const cases: [string, string, string | undefined][] = [
    ['/', businessRoutes.home, undefined],
    [`/projects/${PROJECT}`, businessRoutes.home, PROJECT],
    [`/projects/${PROJECT}/insights`, businessRoutes.insights, PROJECT],
    [`/projects/${PROJECT}/recommendations`, businessRoutes.recommendations, PROJECT],
    [`/projects/${PROJECT}/search`, businessRoutes.search, PROJECT],
    [`/projects/${PROJECT}/ask`, businessRoutes.threads, PROJECT],
    [`/projects/${PROJECT}/lists`, businessRoutes.lists, PROJECT],
    [`/projects/${PROJECT}/lists/abc123`, `${businessRoutes.lists}/abc123`, PROJECT],
    [`/projects/${PROJECT}/exec-summaries`, businessRoutes.summaries, PROJECT],
    [`/projects/${PROJECT}/reports`, businessRoutes.reports, PROJECT],
    [`/projects/${PROJECT}/discoveries/${RUN}/executive-summary`, `${businessRoutes.summaries}/${RUN}`, PROJECT],
    // The run rides along: a finding that reached the discovery but not
    // the standalone collection opens from the full view's link alone,
    // and the detail offers that address when it cannot find the document.
    [
      `/projects/${PROJECT}/discoveries/${RUN}/insights/${FINDING}`,
      `${businessRoutes.insight(FINDING)}?run=${RUN}`,
      PROJECT,
    ],
    [
      `/projects/${PROJECT}/discoveries/${RUN}/recommendations/${FINDING}`,
      `${businessRoutes.recommendation(FINDING)}?run=${RUN}`,
      PROJECT,
    ],
  ];

  it.each(cases)('maps %s', (from, to, projectId) => {
    const destination = businessDestination(from);
    expect(destination.mapped).toBe(true);
    expect(destination.url).toBe(to);
    expect(destination.projectId).toBe(projectId);
  });

  it('carries the project through, so a colleague’s link opens the right one', () => {
    // Without this, project B's insights URL would render project A's
    // findings — the reader's own last-active project.
    expect(businessDestination(`/projects/${PROJECT}/insights`).projectId).toBe(PROJECT);
  });

  it('keeps a query parameter only where the business screen means the same by it', () => {
    // With the project it was searched in: a link to project A's search
    // must not become project B's search the moment the reader switches.
    expect(businessDestination(`/projects/${PROJECT}/search`, '?q=churn').url).toBe(
      `${businessRoutes.search}?q=churn&p=${PROJECT}`,
    );
    expect(businessDestination(`/projects/${PROJECT}/search`, '').url).toBe(businessRoutes.search);
    expect(
      businessDestination(`/projects/${PROJECT}/discoveries/${RUN}/executive-summary`, '?version=3').url,
    ).toBe(`${businessRoutes.summaries}/${RUN}?version=3`);
    // An Ask page opened with a question opens a chat already asking it.
    expect(businessDestination(`/projects/${PROJECT}/ask`, '?q=why%20churn').url).toContain('q=why%20churn');
    // Anything the business screen would ignore is dropped rather than passed on.
    expect(businessDestination(`/projects/${PROJECT}/insights`, '?tab=raw&page=4').url).toBe(
      businessRoutes.insights,
    );
  });
});

describe('businessDestination — everything else explains itself', () => {
  // What stays in the full view (24 Dec 2026): learning sessions, project
  // creation, the playbook library and fine-tuning.
  const outside = [
    `/projects/${PROJECT}/discoveries/${RUN}`,
    `/projects/${PROJECT}/generate`,
    '/projects/new',
    '/domain-packs',
    '/system',
    '/finetuning/datasets',
    '/features/reports',
  ];

  it.each(outside)('sends %s to the page that explains it', (from) => {
    const destination = businessDestination(from);
    expect(destination.mapped).toBe(false);
    // Never a 404 and never a dead end: the path travels with it so the
    // switch can open exactly that page in the full view.
    expect(destination.url).toBe(businessRoutes.needsFullView(from));
  });

  it('does not treat /projects/new as a project id', () => {
    expect(businessDestination('/projects/new').projectId).toBeUndefined();
  });

  it('keeps the whole original path, query included, for the switch back', () => {
    expect(businessDestination(`/projects/${PROJECT}/discoveries/${RUN}`, '?tab=steps').url).toBe(
      businessRoutes.needsFullView(`/projects/${PROJECT}/discoveries/${RUN}?tab=steps`),
    );
  });

  it('treats the Playbook editor as part of the Playbook, not as Ask', () => {
    // Same route as Ask, a different conversation: ?surface=playbook writes
    // the project's analysis areas, so it goes to Settings with the Playbook.
    const destination = businessDestination(`/projects/${PROJECT}/ask`, '?surface=playbook&datasource=default');
    expect(destination).toEqual({
      url: `/b/settings/projects/${PROJECT}/ask?surface=playbook&datasource=default`,
      projectId: PROJECT,
      mapped: true,
    });
  });
});

describe('businessDestination — the admin pages are in Settings', () => {
  const inSettings = [
    `/projects/${PROJECT}/settings`,
    `/projects/${PROJECT}/settings/insight-scoring`,
    `/projects/${PROJECT}/settings/schema-editor`,
    `/projects/${PROJECT}/settings/web-tools`,
    `/projects/${PROJECT}/data-sources`,
    `/projects/${PROJECT}/sources`,
    `/projects/${PROJECT}/discovery-scope`,
    `/projects/${PROJECT}/schedules`,
    `/projects/${PROJECT}/prompts`,
    `/projects/${PROJECT}/prompts/history`,
    `/projects/${PROJECT}/integrations`,
    `/projects/${PROJECT}/access`,
    `/projects/${PROJECT}/governance`,
    `/projects/${PROJECT}/audit`,
    `/projects/${PROJECT}/questions`,
    `/projects/${PROJECT}/ledger`,
    `/projects/${PROJECT}/features/governance`,
  ];

  it.each(inSettings)('sends %s to the same path under /b/settings, on its project', (from) => {
    expect(businessDestination(from)).toEqual({ url: `/b/settings${from}`, projectId: PROJECT, mapped: true });
  });

  it.each(['/settings/roles', '/settings/usage', '/settings/usage/person', '/settings/usage/conversations/s1', '/settings/license', '/settings/diagnostics'])(
    'sends %s to the same path under /b',
    (from) => {
      expect(businessDestination(from)).toEqual({ url: `/b${from}`, projectId: undefined, mapped: true });
    },
  );

  it('takes the query with it: a tab, a date range, a person', () => {
    expect(businessDestination('/settings/usage/person', '?range=30d&person=u1').url).toBe(
      '/b/settings/usage/person?range=30d&person=u1',
    );
    expect(businessDestination(`/projects/${PROJECT}/settings`, 'tab=models').url).toBe(
      `/b/settings/projects/${PROJECT}/settings?tab=models`,
    );
  });

  it('knows a Settings address from the full-view path it mirrors', () => {
    expect(fullViewPathOfSettings(`/b/settings/projects/${PROJECT}/governance`)).toBe(`/projects/${PROJECT}/governance`);
    expect(fullViewPathOfSettings('/b/settings/roles')).toBe('/settings/roles');
    expect(fullViewPathOfSettings('/b/settings')).toBeNull();
    expect(fullViewPathOfSettings('/b/settings/projects/new/settings')).toBeNull();
    expect(fullViewPathOfSettings(`/b/settings/projects/${PROJECT}/discoveries`)).toBeNull();
  });
});

describe('isBusinessPath', () => {
  it('is true inside the business view and false elsewhere', () => {
    expect(isBusinessPath('/b')).toBe(true);
    expect(isBusinessPath('/b/insights')).toBe(true);
    expect(isBusinessPath('/b/threads/abc')).toBe(true);
    expect(isBusinessPath('/')).toBe(false);
    expect(isBusinessPath('/bulk')).toBe(false);
    expect(isBusinessPath('/projects/x/b')).toBe(false);
  });
});

describe('businessRoutes', () => {
  it('builds the entry points the home tiles and search lead to', () => {
    expect(businessRoutes.insightsBySeverity('high')).toBe('/b/insights?severity=high');
    expect(businessRoutes.insightsChecked).toBe('/b/insights?checked=true');
    expect(businessRoutes.insightsByArea('user retention')).toBe('/b/insights?area=user%20retention');
  });

  it('escapes an id rather than interpolating it raw', () => {
    expect(businessRoutes.insight('a/../b')).toBe('/b/insights/a%2F..%2Fb');
  });

  it('makes every new chat a distinct location', () => {
    // Without the nonce, "New chat" from an open chat keeps the mounted
    // screen and its session, and nothing appears to happen.
    expect(businessRoutes.newThreadFresh()).toMatch(/^\/b\/threads\/new\?n=\d+$/);
    expect(businessRoutes.askQuestion('why?')).toMatch(/^\/b\/threads\/new\?q=why%3F&n=\d+$/);
  });

  it('seeds a chat with the kind and the id, never with prose', () => {
    const href = businessRoutes.askAbout({ type: 'insight', id: FINDING });
    expect(href).toContain('seed_type=insight');
    expect(href).toContain(`seed_id=${FINDING}`);
    expect(href).not.toContain('q=');
    // An empty question would be worse than none: the screen would try to ask it.
    expect(businessRoutes.askAbout({ type: 'insight', id: FINDING, question: '' })).not.toContain('q=');
    expect(businessRoutes.askAbout({ type: 'insight', id: FINDING, question: 'why' })).toContain('q=why');
  });

  it('names the project a seeded chat belongs to, question or no question', () => {
    // The seed is an id the server resolves inside ONE project. A copied
    // link opened against another one showed the finding in the composer
    // and then answered without it.
    expect(
      businessRoutes.askAbout({ type: 'insight', id: FINDING, projectId: PROJECT }),
    ).toContain(`p=${PROJECT}`);
    expect(
      businessRoutes.askAbout({ type: 'insight', id: FINDING, question: 'why', projectId: PROJECT }),
    ).toContain(`p=${PROJECT}`);
  });

  it('addresses a summary by its run, and a version only when asked', () => {
    expect(businessRoutes.summary(RUN)).toBe(`/b/summaries/${RUN}`);
    expect(businessRoutes.summary(RUN, 3)).toBe(`/b/summaries/${RUN}?version=3`);
    expect(businessRoutes.summary(RUN, 0)).toBe(`/b/summaries/${RUN}`);
  });
});
