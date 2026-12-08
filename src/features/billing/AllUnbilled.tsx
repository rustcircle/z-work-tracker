// The unbilled time of every project at once, for a period: one table per project with time, and the total time.
// Summaries stay per project (each has its own reference, currency and rounding), so this is a preview and a copy.
import { useEffect, useState } from 'react';

import { formatDuration } from '../../components/format';
import { api } from '../../lib/api';
import { errorMessage } from '../../lib/errorMessage';
import type { Project, Snapshot, SummaryPreview } from '../../lib/types';
import { feeText, hasCents, noAmountReason, periodText, summaryText } from './billingText';
import { CopyButton, RowsTable } from './parts';

interface Loaded {
  key: string;
  snapshot: Snapshot;
  previews: { project: Project; data: SummaryPreview }[];
  error: string | null;
}

export function AllUnbilled({ snapshot, projects, from, to, zone, hide }: { snapshot: Snapshot; projects: readonly Project[]; from: string; to: string; zone: string; hide: boolean }) {
  const key = `${from}|${to}|${zone}|${projects.map((p) => p.id).join(',')}`;
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all(projects.map(async (project) => ({ project, data: await api.summaryPreview({ projectId: project.id, from, to, zone }) }))).then(
      (previews) => {
        if (alive) setLoaded({ key, snapshot, previews, error: null });
      },
      (e: unknown) => {
        if (alive) setLoaded({ key, snapshot, previews: [], error: errorMessage(e) });
      },
    );
    return () => {
      alive = false;
    };
  }, [projects, from, to, zone, key, snapshot]);

  const current = loaded && loaded.key === key ? loaded : null;
  const withRows = current?.previews.filter((p) => p.data.rows.length > 0) ?? [];
  const sum = (k: 'exactSecs' | 'billableSecs'): number => withRows.reduce((a, p) => a + p.data[k], 0);
  const text = (): string =>
    withRows
      .map(({ project, data }) => summaryText({ projectName: project.name, noAmount: noAmountReason(project), fee: feeText(project, false), from, to, zone, rows: data.rows, totals: data.totals, hide, runningExcluded: data.runningExcluded }))
      .join('\n\n');

  return (
    <>
      <div className="bl-result" aria-busy={current === null} data-testid="billing-all-projects">
        {current === null && <p className="muted">Loading…</p>}
        {current?.error && (
          <p className="bl-error" role="alert">
            {current.error}
          </p>
        )}
        {current && !current.error && withRows.length === 0 && <p className="bl-empty">No project has unbilled time in that period.</p>}
        {withRows.length > 0 && (
          <p className="bl-hint" data-testid="billing-all-totals">
            All projects, {periodText(from, to, zone)}: <strong>{formatDuration(sum('billableSecs'))}</strong> billable ({formatDuration(sum('exactSecs'))} exact) in {withRows.length} {withRows.length === 1 ? 'project' : 'projects'}.
          </p>
        )}
        {withRows.map(({ project, data }) => {
          const noAmount = noAmountReason(project);
          return (
            <section key={project.id} className="bl-all-project" aria-label={`Unbilled time of ${project.name}`}>
              <h4 className="bl-all-name">
                <span className="pp-dot" style={{ background: project.color }} aria-hidden="true" /> {project.name}
                {project.archived ? ' (archived)' : ''}
              </h4>
              <RowsTable rows={data.rows} totals={data.totals} hide={hide} showAmount={noAmount === null && hasCents(data.totals)} caption={`Unbilled time of ${project.name}`} />
            </section>
          );
        })}
      </div>
      <div className="form-actions" aria-label="Summary actions" role="group">
        <CopyButton key={key} label="Copy" getText={text} disabled={withRows.length === 0} />
      </div>
      <p className="field-hint">A summary bills one project. To create one, choose its project above.</p>
    </>
  );
}
