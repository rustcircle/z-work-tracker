// The default price per hour (1.5): the price a new project starts with, and one click to give it to every project
// that has none. It is always copied into a project's own prices, never used in their place, so earnings come out the
// same on every version of the app and every computer, whatever the default is changed to later.
import { useState } from 'react';

import { useApp } from '../../app/store';
import { useReadOnly } from '../../app/useReadOnly';
import { Button, Field } from '../../components/ui';
import { useCommands } from '../../components/useCommands';
import { api } from '../../lib/api';
import { MASK, money } from '../../lib/billing';
import type { Currency, Project, RateVersion, Snapshot } from '../../lib/types';
import { FROM_THE_START, centsToInput, parsePrice, rateAt } from '../projects/projectLogic';
import { ReadOnlyNote } from './ReadOnlyNote';

/** Billable hourly projects that are not archived and have no price now: what "give them the default" changes. */
export function projectsWithoutPrice(snapshot: Snapshot, nowSec: number): Project[] {
  return snapshot.projects.filter((p) => !p.archived && p.billable && p.billingType === 'hourly' && (rateAt(snapshot.rates, p.id, nowSec)?.rateCents ?? null) === null);
}

const neverPriced = (rates: readonly RateVersion[], projectId: string): boolean => !rates.some((r) => r.projectId === projectId && !r.deleted);

export function DefaultRateSection() {
  const { snapshot, nowSec } = useApp();
  const { act } = useCommands();
  const { readOnly } = useReadOnly();
  const stored = snapshot.settings.defaultRate ?? null;
  const hide = snapshot.prefs.hideEarnings;
  // What is typed, or null while the fields show the stored default, which can change from another computer.
  const [priceDraft, setPrice] = useState<string | null>(null);
  const [currencyDraft, setCurrency] = useState<Currency | null>(null);
  const [backdate, setBackdate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const price = priceDraft ?? centsToInput(stored?.rateCents ?? null);
  const currency = currencyDraft ?? stored?.currency ?? snapshot.prefs.lastCurrency ?? 'EUR';
  const parsed = parsePrice(price);
  const changed = parsed.ok && (parsed.cents !== (stored?.rateCents ?? null) || (parsed.cents !== null && currency !== stored?.currency));
  const without = projectsWithoutPrice(snapshot, nowSec);

  async function save(): Promise<void> {
    if (!parsed.ok || readOnly) return;
    setDone(null);
    const ok = await act(() => api.setSetting('defaultRate', parsed.cents === null ? null : { rateCents: parsed.cents, currency }));
    if (ok) {
      setPrice(null);
      setCurrency(null);
      setDone(parsed.cents === null ? 'No default price now. New projects start with no price.' : 'Saved. New projects start with this price.');
    }
  }

  async function apply(): Promise<void> {
    if (!stored || readOnly) return;
    setBusy(true);
    setDone(null);
    let given = 0;
    for (const p of without) {
      const back = backdate && neverPriced(snapshot.rates, p.id);
      const ok = await act(() => api.setRate({ projectId: p.id, rateCents: stored.rateCents, currency: stored.currency, effectiveFrom: back ? FROM_THE_START : null, confirmRetroactive: back }));
      if (!ok) break;
      given += 1;
    }
    setBusy(false);
    setDone(given === 0 ? null : `Gave ${given} ${given === 1 ? 'project' : 'projects'} the default price${given < without.length ? `; ${without.length - given} could not be changed, see the message above` : ''}.`);
  }

  const shown = stored ? `${hide ? MASK : money(stored.currency, stored.rateCents)}/h` : 'None';
  return (
    <div className="settings-stack" data-testid="default-rate">
      <ReadOnlyNote />
      <p>The price per hour a new project starts with. Each project keeps its own price: changing the default later changes no project, and a project can always have a price of its own.</p>
      <form
        className="row-fields"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label="Default price per hour" error={parsed.ok ? null : parsed.error} hint="Blank for no default.">
          {({ id, describedBy }) => <input id={id} className="input input-narrow" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} aria-describedby={describedBy} placeholder="none" disabled={readOnly} />}
        </Field>
        <Field label="Currency">
          {({ id }) => (
            <select id={id} className="input" value={currency} onChange={(e) => setCurrency(e.target.value as Currency)} disabled={readOnly}>
              <option value="EUR">EUR (€)</option>
              <option value="USD">USD ($)</option>
            </select>
          )}
        </Field>
        <div className="form-actions">
          <Button variant="primary" type="submit" disabled={!parsed.ok || !changed || readOnly}>
            Save default
          </Button>
        </div>
      </form>
      <p className="field-hint" data-testid="default-rate-now">
        Default now: {shown}.
      </p>
      {stored && without.length > 0 && (
        <div className="settings-stack" data-testid="default-rate-apply">
          <p>
            {without.length === 1 ? 'One billable project has' : `${without.length} billable projects have`} no price: {without.map((p) => p.name).join(', ')}.
          </p>
          <label className="checkbox-row">
            <input type="checkbox" checked={backdate} onChange={(e) => setBackdate(e.target.checked)} disabled={readOnly} />
            <span>Also price the time already logged on projects that never had a price. This changes their past earnings, but not time already on a billing summary.</span>
          </label>
          <div className="form-actions">
            <Button disabled={busy || readOnly} onClick={() => void apply()}>
              {busy ? 'Applying…' : `Give ${without.length === 1 ? 'it' : 'them'} the default price`}
            </Button>
          </div>
          <p className="field-hint">Otherwise the price applies from now on. Each project gets it as its own price, which you can change in Projects.</p>
        </div>
      )}
      {stored && without.length === 0 && snapshot.projects.length > 0 && <p className="field-hint">Every billable hourly project has a price.</p>}
      {done && (
        <p className="field-hint" role="status" data-testid="default-rate-done">
          {done}
        </p>
      )}
    </div>
  );
}
