// The tasks deleted in the last 32 days, and the way back for each. The backend decides what is listed and what can still be restored
// (`Snapshot.recentlyDeleted`, `restore_task`); this words it, asks before it restores, and says so when the backend refuses.
import { useEffect, useRef, useState } from 'react';

import { useApp } from '../../app/store';
import { useReadOnly } from '../../app/useReadOnly';
import { formatDuration, plural } from '../../components/format';
import { IconRestore } from '../../components/icons';
import { Badge, Button, ConfirmDialog } from '../../components/ui';
import { api } from '../../lib/api';
import { errorMessage } from '../../lib/errorMessage';
import { parseIso } from '../../lib/tz';
import type { DeletedTask } from '../../lib/types';
import { ReadOnlyNote } from './ReadOnlyNote';
import { whenLabel } from './syncText';
import './p2time.css';
import './recentlyDeleted.css';

/** How long a deletion can be undone: the backend lists a task, and restores it, while it was deleted no more than this long ago. */
export const RESTORE_WINDOW_DAYS = 32;
const DAY_SECS = 86_400;

/** The last instant the backend still restores a task deleted at `deletedAt`. */
export const restorableUntil = (deletedAt: string): number => parseIso(deletedAt) + RESTORE_WINDOW_DAYS * DAY_SECS;

/**
 * What is left of the 32 days, counted up to a whole day so that a task deleted just now reads "32 days left": "29 days left", and under
 * a day "Less than a day left". The exact last moment is in the row's tooltip.
 */
export function daysLeftText(deletedAt: string, nowSec: number): string {
  const left = restorableUntil(deletedAt) - nowSec;
  return left < DAY_SECS ? 'Less than a day left' : `${plural(Math.ceil(left / DAY_SECS), 'day')} left`;
}

/** The time that comes back with a task, in words. Null for a draft, which never held any. */
export function loggedText(task: DeletedTask): string | null {
  if (task.kind === 'draft') return null;
  return task.loggedSecs > 0 ? `${formatDuration(task.loggedSecs)} logged` : 'No time logged';
}

/** What the page says once a task is back. */
function restoredText(task: DeletedTask, project: string | null): string {
  if (task.kind === 'draft') return `Restored the draft “${task.name}”.`;
  const where = project === null ? 'It is back.' : `It is back in ${project}.`;
  const time = task.loggedSecs > 0 ? ` ${formatDuration(task.loggedSecs)} of logged time counts again.` : '';
  return `Restored “${task.name}”. ${where}${time}`;
}

/**
 * What a restore does, in the confirm. A task deleted with its time brings all of it back, and a computer still on 1.5 keeps hiding that task
 * (its deletion mark is one 1.5 can't lift) until it is updated. A draft was only marked deleted, which 1.5 follows, so it says nothing of 1.5.
 */
function RestoreText({ task, project }: { task: DeletedTask; project: string | null }) {
  const into = project ?? 'its project';
  if (task.kind === 'draft') {
    return (
      <p>
        <strong>{task.name}</strong> comes back to {into} as a draft.
      </p>
    );
  }
  return (
    <>
      {task.loggedSecs > 0 ? (
        <p>
          <strong>{task.name}</strong> comes back to {into} with all the time logged on it ({formatDuration(task.loggedSecs)}). That time counts again.
        </p>
      ) : (
        <p>
          <strong>{task.name}</strong> comes back to {into}, as it was.
        </p>
      )}
      <p className="muted" data-testid="restore-note-1-5">
        Devices still on version 1.5 keep the task hidden until they update.
      </p>
    </>
  );
}

interface RowProps {
  task: DeletedTask;
  /** The project's name, or null when it is gone from the list of projects (it was deleted). */
  project: string | null;
  zone: string;
  nowSec: number;
  readOnly: boolean;
  onRestore: (task: DeletedTask) => void;
}

function DeletedRow({ task, project, zone, nowSec, readOnly, onRestore }: RowProps) {
  const logged = loggedText(task);
  return (
    <li className="rd-row" data-testid="deleted-row" data-task-id={task.id}>
      <div className="rd-main">
        <strong className="rd-name" data-testid="deleted-name">
          {task.name}
        </strong>
        <span className={project === null ? 'rd-project muted' : 'rd-project'} data-testid="deleted-project">
          {project ?? 'Project deleted'}
        </span>
      </div>
      <div className="rd-facts">
        <span data-testid="deleted-when">
          Deleted <time dateTime={task.deletedAt}>{whenLabel(parseIso(task.deletedAt), zone)}</time>
        </span>
        <span className="tabular" data-testid="deleted-days-left" title={`Can be restored until ${whenLabel(restorableUntil(task.deletedAt), zone)}.`}>
          {daysLeftText(task.deletedAt, nowSec)}
        </span>
        {logged === null ? (
          <Badge title="A draft holds no logged time">Draft</Badge>
        ) : (
          <span className="tabular" data-testid="deleted-logged">
            {logged}
          </span>
        )}
      </div>
      <Button small icon={<IconRestore />} aria-label={`Restore ${task.name}`} disabled={readOnly} onClick={() => onRestore(task)}>
        Restore
      </Button>
    </li>
  );
}

export function RecentlyDeletedSection() {
  const { snapshot, zones, nowSec, adopt } = useApp();
  const { readOnly } = useReadOnly();
  const [asking, setAsking] = useState<DeletedTask | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const status = useRef<HTMLParagraphElement | null>(null);

  const projects = new Map(snapshot.projects.map((p) => [p.id, p.name] as const));
  const list = snapshot.recentlyDeleted;

  // The row that held the focus is gone once its task is back: the line that says so takes the focus, and a screen reader reads it.
  useEffect(() => {
    if (result !== null) status.current?.focus();
  }, [result]);

  const ask = (task: DeletedTask): void => {
    setError(null);
    setAsking(task);
  };

  const restore = async (task: DeletedTask): Promise<void> => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      adopt(await api.restoreTask(task.id));
      setAsking(null);
      setResult(restoredText(task, projects.get(task.projectId) ?? null));
    } catch (e) {
      // The backend's own words: the project is gone, the 32 days have run out, or it isn't deleted any more.
      setError(errorMessage(e));
      // The list can be behind what the backend knows (restored on another computer, or the 32 days ran out while this page was open): read it again.
      await api.getSnapshot().then(adopt, () => undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-stack">
      <ReadOnlyNote />
      <p>
        A task you delete, a draft included, stays here for {RESTORE_WINDOW_DAYS} days, and you can bring it back. A task deleted with its time comes back with everything logged on it. After {RESTORE_WINDOW_DAYS} days it can only come back from a backup.
      </p>
      <div aria-live="polite">
        {result !== null && (
          <p ref={status} tabIndex={-1} className="backup-result" role="status" data-testid="restore-result">
            {result}
          </p>
        )}
      </div>
      {list.length === 0 ? (
        <p className="muted" data-testid="deleted-empty">
          Nothing has been deleted in the last {RESTORE_WINDOW_DAYS} days.
        </p>
      ) : (
        <>
          <p className="muted" data-testid="deleted-count">
            {plural(list.length, 'task')}, newest first.
          </p>
          <ul className="rd-list" aria-label="Recently deleted tasks, newest first">
            {list.map((task) => (
              <DeletedRow key={task.id} task={task} project={projects.get(task.projectId) ?? null} zone={zones.active} nowSec={nowSec} readOnly={readOnly} onRestore={ask} />
            ))}
          </ul>
        </>
      )}
      <ConfirmDialog
        open={asking !== null}
        title="Restore this task?"
        confirmLabel="Restore task"
        disabled={busy}
        onCancel={() => setAsking(null)}
        onConfirm={() => {
          if (asking) void restore(asking);
        }}
      >
        {asking && <RestoreText task={asking} project={projects.get(asking.projectId) ?? null} />}
        {error !== null && (
          <p className="field-error" role="alert" data-testid="restore-error">
            Could not restore it: <span>{error}</span>
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
