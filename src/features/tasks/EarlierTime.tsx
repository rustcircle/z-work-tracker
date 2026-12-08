// Time worked before a task was started: entered on the new-task form or on a draft's card, and saved with the
// draft started, paused or finished in one backend step (`add_draft_time`), so the clock never has to run first.
import { useId, useState } from 'react';

import { useApp, useAppState } from '../../app/store';
import { useReadOnly } from '../../app/useReadOnly';
import { formatDuration } from '../../components/format';
import { Button, Modal } from '../../components/ui';
import { useToast } from '../../components/Toasts';
import { api } from '../../lib/api';
import { toIso, zoneLabel } from '../../lib/tz';
import type { AfterDraftTime, Snapshot, Task } from '../../lib/types';
import { attempt, sentence } from './details/attempt';
import { ReasonField, WallInputs } from './details/parts';
import { fieldFromInstant, wallToInstant, type WallField } from './details/wall';

export const EARLIER_REASON = 'Worked before the task was added';

export interface EarlierTime {
  on: boolean;
  setOn: (on: boolean) => void;
  start: WallField;
  setStart: (v: WallField) => void;
  end: WallField;
  setEnd: (v: WallField) => void;
  reason: string;
  setReason: (v: string) => void;
  errors: { start?: string; end?: string };
  setErrors: (e: { start?: string; end?: string }) => void;
  /** An overlap the backend refused, which the user may accept with "Add anyway", and the step to repeat. */
  overlap: { message: string; then: AfterDraftTime } | null;
  setOverlap: (o: { message: string; then: AfterDraftTime } | null) => void;
}

/** The fields' state. The time starts as the hour before now, in the zone shown. */
export function useEarlierTime(initiallyOn = false): EarlierTime {
  const { nowSec, zones } = useApp();
  const [on, setOn] = useState(initiallyOn);
  const [start, setStart] = useState(() => fieldFromInstant(nowSec - 3600, zones.active));
  const [end, setEnd] = useState(() => fieldFromInstant(nowSec, zones.active));
  const [reason, setReason] = useState(EARLIER_REASON);
  const [errors, setErrors] = useState<{ start?: string; end?: string }>({});
  const [overlap, setOverlap] = useState<EarlierTime['overlap']>(null);
  return { on, setOn, start, setStart, end, setEnd, reason, setReason, errors, setErrors, overlap, setOverlap };
}

/** The span as instants, or null with the fields' errors set. */
export function resolveEarlier(e: EarlierTime, zone: string): { start: number; end: number } | null {
  const s = wallToInstant(e.start, zone, 'Start');
  const en = wallToInstant(e.end, zone, 'End');
  let errors: { start?: string; end?: string } = { start: s.ok ? undefined : s.message, end: en.ok ? undefined : en.message };
  if (s.ok && en.ok && en.at <= s.at) errors = { end: 'The end must be after the start.' };
  e.setErrors(errors);
  return s.ok && en.ok && !errors.end ? { start: s.at, end: en.at } : null;
}

/**
 * Sends the time and what the draft becomes. Returns true once it is saved. An overlap is kept for "Add anyway",
 * any other refusal is shown by `fail`.
 */
export async function sendEarlier(e: EarlierTime, taskId: string, span: { start: number; end: number }, then: AfterDraftTime, allowOverlap: boolean, done: { adopt: (s: Snapshot) => void; fail: (message: string) => void; paused: (name: string) => void }): Promise<boolean> {
  const r = await attempt(() => api.addDraftTime({ taskId, start: toIso(span.start), end: toIso(span.end), reason: e.reason.trim(), subtaskId: null, allowOverlap }, then));
  if (!r.ok) {
    if (r.error.code === 'overlap') e.setOverlap({ message: sentence(r.error.message), then });
    else done.fail(sentence(r.error.message));
    return false;
  }
  e.setOverlap(null);
  done.adopt(r.value.snapshot);
  if (r.value.autoPausedTaskName) done.paused(r.value.autoPausedTaskName);
  return true;
}

/** The checkbox, and the span and reason once it is ticked. */
export function EarlierTimeFields({ e, busy, onAnyway, toggle = true }: { e: EarlierTime; busy: boolean; onAnyway: (then: AfterDraftTime) => void; toggle?: boolean }) {
  const { nowSec, zones } = useApp();
  const ro = useReadOnly();
  const hintId = useId();
  const zone = zones.active;
  const s = wallToInstant(e.start, zone, 'Start');
  const en = wallToInstant(e.end, zone, 'End');
  const length = s.ok && en.ok && en.at > s.at ? en.at - s.at : null;
  const edited = (): void => e.setOverlap(null);
  return (
    <div className="earlier-time" data-testid="earlier-time">
      {toggle && (
        <label className="earlier-toggle">
          <input type="checkbox" checked={e.on} onChange={(ev) => e.setOn(ev.target.checked)} aria-describedby={hintId} />
          <span>I already worked on this</span>
        </label>
      )}
      {toggle && (
        <p className="field-hint" id={hintId}>
          {e.on ? 'Enter the time already worked. Save it paused or finished, and the clock does not run; or Start, and the clock runs on from now.' : 'Tick to add time worked before now, without starting the clock.'}
        </p>
      )}
      {e.on && (
        <>
          <p className="field-hint">Times are in {zoneLabel(zone, nowSec)}.{length !== null ? ` That is ${formatDuration(length)}.` : ''}</p>
          <div className="form-grid">
            <WallInputs
              legend="Start"
              value={e.start}
              zone={zone}
              error={e.errors.start}
              onChange={(v) => {
                e.setStart(v);
                edited();
              }}
            />
            <WallInputs
              legend="End"
              value={e.end}
              zone={zone}
              error={e.errors.end}
              onChange={(v) => {
                e.setEnd(v);
                edited();
              }}
            />
          </div>
          <ReasonField
            label="Note for the history (optional)"
            value={e.reason}
            onChange={(v) => {
              e.setReason(v);
              edited();
            }}
          />
          {e.overlap && (
            <div className="details-warning" role="alert">
              <p>{e.overlap.message}</p>
              <p>Add anyway keeps both, and both count.</p>
              <Button small disabled={busy || ro.readOnly} title={ro.why ?? undefined} onClick={() => onAnyway(e.overlap?.then ?? 'pause')}>
                Add anyway
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** "Add time worked" on a draft's card: the draft keeps its name and description and gets the time, paused or finished. */
export function DraftTimeButton({ task }: { task: Task }) {
  const [open, setOpen] = useState(false);
  const ro = useReadOnly();
  return (
    <>
      <Button small aria-haspopup="dialog" disabled={ro.readOnly} title={ro.why ?? `Add time already worked on ${task.name}`} onClick={() => setOpen(true)}>
        Add time worked
      </Button>
      {open && <DraftTimeDialog task={task} onClose={() => setOpen(false)} />}
    </>
  );
}

function DraftTimeDialog({ task, onClose }: { task: Task; onClose: () => void }) {
  const { adopt, zones } = useAppState();
  const toast = useToast();
  const ro = useReadOnly();
  const e = useEarlierTime(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(then: AfterDraftTime, allowOverlap = false): Promise<void> {
    if (ro.readOnly) return;
    const span = resolveEarlier(e, zones.active);
    if (!span) return;
    setBusy(true);
    setError(null);
    const ok = await sendEarlier(e, task.id, span, then, allowOverlap, {
      adopt,
      fail: (m) => setError(m),
      paused: (name) => toast.push(`Paused "${name}" because you started "${task.name}". Only one task is timed at a time.`),
    });
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <Modal
      open
      title={`Add time worked: ${task.name}`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button disabled={busy || ro.readOnly} onClick={() => void save('finish')}>
            Save as finished
          </Button>
          <Button variant="primary" disabled={busy || ro.readOnly} onClick={() => void save('pause')}>
            Save paused
          </Button>
        </>
      }
    >
      <p className="muted details-lead">Time you worked on this draft before starting it. Saved paused, it waits for Resume or Stop; saved as finished, it is stopped. The clock does not run either way.</p>
      <EarlierTimeFields e={e} busy={busy} toggle={false} onAnyway={(then) => void save(then, true)} />
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
