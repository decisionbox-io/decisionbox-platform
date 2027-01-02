'use client';

// The documents this project has produced (#519).
//
// The in-chat card hands over a document the moment it is written, which
// covers the reader who asked for it; this list is for the one who did not — a
// document written last week, in a conversation they have since closed, is
// otherwise reachable only by finding that conversation again
// (`features/reports/reports_screen.dart`).
//
// Every version stays downloadable, so a figure someone has already shared
// never changes under them. Read-only: nothing here generates, regenerates,
// re-styles or deletes a document. Deliberately NOT capability-gated either —
// the `reports` capability says whether documents can still be produced, not
// whether stored ones can be read, and the server keeps the library readable
// when generation is switched off.

import { useEffect, useState } from 'react';
import { IconChevronDown, IconChevronRight, IconDownload } from '@tabler/icons-react';
import { useBusiness } from '@/components/business/BusinessProvider';
import {
  ContentWidth,
  EmptyState,
  InlineError,
  LoadingBlocks,
  NoProjectSelected,
} from '@/components/business/kit';
import FindingsTabs from '@/components/business/findings/FindingsTabs';
import { businessRoutes } from '@/lib/business/routes';
import {
  FORMAT_LABELS,
  describeMetrics,
  downloadURL,
  formatBytes,
  reportsApi,
  type Report,
} from '@/lib/reports-api';
import { count, date, relativeDate } from '@/lib/business/format';
import { errorMessage } from '@/lib/business/findings-api';

const PAGE_SIZE = 50;

export default function BusinessReportsPage() {
  const { projectId } = useBusiness();
  const [reports, setReports] = useState<Report[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // The next page failing is not the list failing: the pages already read
  // are still on screen, and retrying must ask for the page that was
  // missed rather than starting the list again from the top.
  const [pageError, setPageError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    reportsApi
      .list(projectId, { limit: PAGE_SIZE })
      .then((page) => {
        if (cancelled) return;
        setReports(page.reports);
        setTotal(page.total);
        setError(null);
        setPageError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setReports([]);
        setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, nonce]);

  if (!projectId) {
    return (
      <NoProjectSelected>
        Pick a project from the sidebar to see the documents it has produced.
      </NoProjectSelected>
    );
  }

  const rows = reports ?? [];

  const loadMore = async () => {
    setLoadingMore(true);
    setPageError(null);
    try {
      const page = await reportsApi.list(projectId, { limit: PAGE_SIZE, offset: rows.length });
      setReports([...rows, ...page.reports]);
      setTotal(page.total);
    } catch (err: unknown) {
      setPageError(errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <ContentWidth>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="b-reports">
        <FindingsTabs />
        {/* "None" is something the server has to SAY. A refused read
            establishes neither that the library is empty nor that this
            reader could fill it. */}
        {!error && rows.length > 0 && (
          <p data-testid="b-reports-count" style={{ margin: 0, fontSize: 14, lineHeight: '20px', color: 'var(--dbx-text-tertiary)' }}>
            {`${count(total || rows.length)} ${(total || rows.length) === 1 ? 'document' : 'documents'}`} · Every version stays downloadable, so a figure already shared never changes.
          </p>
        )}
        {!error && reports !== null && rows.length === 0 && (
          <EmptyState
            title="No reports yet"
            description="Ask Chat for a one-page report, a slide deck or a spreadsheet. You’ll find it here."
            action={
              <a
                href={businessRoutes.newThreadFresh()}
                data-testid="b-reports-ask"
                className="dbx-b-btn dbx-b-btn-primary"
              >
                Ask Chat
              </a>
            }
            testId="b-reports-empty"
          />
        )}

        {error && <InlineError message={error} onRetry={() => setNonce((n) => n + 1)} testId="b-reports-error" />}

        {reports === null && <LoadingBlocks rows={3} height={70} />}

        {rows.length > 0 && (
          // The portal's list: one panel of rows.
          <div data-testid="b-reports-rows" className="dbx-b-panel dbx-b-rows">
            {rows.map((report) => {
              const open = expanded === report.id;
              const latest = report.versions?.[report.versions.length - 1];
              return (
                <div key={report.id} data-testid={`b-report-${report.id}`}>
                  <div
                    style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px' }}
                  >
                    <button
                      type="button"
                      onClick={() => setExpanded(open ? null : report.id)}
                      aria-expanded={open}
                      aria-label={open ? 'Hide versions' : 'Show versions'}
                      style={{
                        display: 'inline-flex',
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--dbx-text-tertiary)',
                        cursor: 'pointer',
                        padding: 2,
                      }}
                    >
                      {open ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
                    </button>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span
                        style={{
                          display: 'block',
                          fontSize: 15,
                          fontWeight: 600,
                          lineHeight: '22px',
                          color: 'var(--dbx-text-primary)',
                        }}
                      >
                        {report.title}
                      </span>
                      <span style={{ display: 'block', marginTop: 4, fontSize: 12, lineHeight: '16px', color: 'var(--dbx-text-tertiary)' }}>
                        {FORMAT_LABELS[report.format] ?? report.format}
                        {report.versions?.length > 1 ? ` · ${report.versions.length} versions` : ''}
                        {report.updated_at ? ` · ${relativeDate(report.updated_at)}` : ''}
                        {/* Only `data_as_of` supports a freshness claim: it is
                            when the numbers in the document were read, which
                            is not when the file was written. */}
                        {report.data_as_of ? ` · data as of ${date(report.data_as_of)}` : ''}
                      </span>
                    </span>
                    {latest && (
                      <span style={{ fontSize: 12, color: 'var(--dbx-text-tertiary)', flexShrink: 0 }}>
                        {formatBytes(latest.size_bytes)}
                      </span>
                    )}
                    <a
                      href={downloadURL(projectId, report.id)}
                      data-testid={`b-report-download-${report.id}`}
                      className="dbx-b-btn dbx-b-btn-outline"
                      style={{ flexShrink: 0 }}
                    >
                      <IconDownload size={14} />
                      Download
                    </a>
                  </div>

                  {open && (
                    <div style={{ padding: '0 16px 12px 50px' }}>
                      {(report.versions ?? []).slice().reverse().map((version) => (
                        <div
                          key={version.version}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            padding: '7px 0',
                            borderTop: '1px solid var(--dbx-border-default)',
                            fontSize: 14,
                            lineHeight: '20px',
                            color: 'var(--dbx-text-secondary)',
                          }}
                        >
                          <span style={{ fontWeight: 600, color: 'var(--dbx-text-primary)' }}>
                            v{version.version}
                          </span>
                          <span style={{ flex: 1, minWidth: 0 }}>{describeMetrics(version)}</span>
                          <span>{formatBytes(version.size_bytes)}</span>
                          <span>{relativeDate(version.created_at)}</span>
                          <a
                            href={downloadURL(projectId, report.id, version.version)}
                            style={{ color: 'var(--dbx-link)', fontWeight: 600, textDecoration: 'none' }}
                          >
                            Download
                          </a>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* The page that failed, retried at the offset it failed on. */}
        {pageError && (
          <InlineError
            message={pageError}
            onRetry={() => void loadMore()}
            testId="b-reports-page-error"
          />
        )}

        {rows.length > 0 && total > rows.length && (
          <button
            type="button"
            onClick={() => void loadMore()}
            disabled={loadingMore}
            data-testid="b-reports-load-more"
            className="dbx-b-btn dbx-b-btn-outline"
            style={{ alignSelf: 'center' }}
          >
            {loadingMore ? 'Loading…' : `Load more (${total - rows.length} left)`}
          </button>
        )}
      </div>
    </ContentWidth>
  );
}
