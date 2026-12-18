// "Archive old tasks...": archives, in one step, every stopped task that was last worked before a day the user chooses. The dialog says how
// many that is before anything is sent, using the backend's own rule (`archiveLogic`), and sends the start of that day, in the zone the page
// shows days in, as an instant.
import { useMemo, useState } from 'react';

import { useApp } from '../../app/store';
import { useReadOnly } from '../../app/useReadOnly';
import { dayLabel, plural } from '../../components/format';
import { useToast } from '../../components/Toasts';
import { Button, Field, Modal } from '../../components/ui';
import { api } from '../../lib/api';
import { errorMessage } from '../../lib/errorMessage';
import { cityOf, toIso } from '../../lib/tz';
import { DayInput } from '../analysis/DayInput';
import { FIRST_ARCHIVE_DAY, LAST_ARCHIVE_DAY, cutoffOf, defaultArchiveDay, isArchiveDay, lastSegmentEnds, tasksArchivedBefore } from './archiveLogic';
import './archive.css';

/**
 * Mount it while it is shown: it opens on the default day each time, and nothing of it is kept after Cancel. Closing it gives focus back to the
 * button that opened it, but when it has archived, that button may be gone and the tasks are elsewhere: `onArchived` has the rail take focus to
 * where they went. `viaKeyboard` is whether Archive was pressed from the keyboard.
 */
export function ArchiveOldDialog({ onClose, onArchived }: { onClose: () => void; onArchived: (viaKeyboard: boolean) => void }) {
  const { snapshot, zones, nowSec, adopt } = useApp();
  const ro = useReadOnly();
  const toast = useToast();
  const zone = zones.active;
  const [day, setDay] = useState(() => defaultArchiveDay(nowSec, zone));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ends = useMemo(() => lastSegmentEnds(snapshot.rawSegments, nowSec), [snapshot.rawSegments, nowSec]);
  const cutoff = cutoffOf(day, zone);
  const due = useMemo(() => tasksArchivedBefore(snapshot.tasks, ends, cutoff), [snapshot.tasks, ends, cutoff]);
  const count = due.length;

  async function archive(viaKeyboard: boolean): Promise<void> {
    if (ro.readOnly || busy || count === 0) return;
    setBusy(true);
    setError(null);
    try {
      const done = await api.archiveTasksBefore(toIso(cutoff));
      adopt(done.snapshot);
      toast.push(done.count === 0 ? 'No task needed archiving.' : `Archived ${plural(done.count, 'task')}. ${done.count === 1 ? 'It is' : 'They are'} under Archived at the bottom of the task list.`);
      onArchived(viaKeyboard);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title="Archive old tasks"
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || count === 0 || ro.readOnly} title={ro.why ?? undefined} onClick={(e) => void archive(e.detail === 0)}>
            {count === 0 ? 'Archive' : `Archive ${plural(count, 'task')}`}
          </Button>
        </>
      }
    >
      <p>Archive the stopped tasks you have not worked on since a day you choose, to keep the task list short.</p>
      <p className="muted">
        They move to Archived at the bottom of the list. Their time still counts in the Timeline, Analysis, Billing and exports, and you can unarchive any of them. Drafts, paused and running tasks stay where they are.
      </p>
      <Field label="Last worked before" hint={`Counted from the start of that day, ${cityOf(zone)} time.`}>
        {({ id, describedBy }) => (
          <DayInput id={id} className="input archive-day" data-autofocus="" min={FIRST_ARCHIVE_DAY} max={LAST_ARCHIVE_DAY} aria-describedby={describedBy} value={day} onDay={(d) => isArchiveDay(d) && setDay(d)} />
        )}
      </Field>
      <p className="archive-count" role="status" aria-live="polite" data-testid="archive-count">
        {count === 0 ? `No stopped task was last worked before ${dayLabel(day)}.` : `${plural(count, 'stopped task')} will be archived.`}
      </p>
      {ro.readOnly && <p className="muted">{ro.why}</p>}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
