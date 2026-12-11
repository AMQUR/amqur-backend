import { useState } from 'react';
import { api, session } from '../api';
import { fmtDate, useAsync } from '../hooks';
import { Card, Empty, ErrorNote } from '../ui';

type Feed = {
  feedSourceKey: string;
  vehicles: number;
  withheldFromCustomers: number;
  inTransit: number;
  missing: number;
  removed: number;
  byDerivedStatus: { RECONCILED_BASIC: number; PENDING_RECONCILIATION: number; NOT_COMPUTED: number };
};
type Store = {
  locationId: string | null;
  vehicles: number;
  reconciledBasic: number;
  pending: number;
  notComputed: number;
  withheldFromCustomers: number;
  missing: number;
  removed: number;
  feeds: Feed[];
};
type Report = { generatedAt: string; stores: Store[] };

export function InventoryReconciliation({ locationId }: { locationId: string }) {
  const q = locationId ? `?locationId=${encodeURIComponent(locationId)}` : '';
  const report = useAsync(() => api<Report>(`/ops/inventory/reconciliation${q}`), [locationId]);
  const canWrite = ['SUPER_ADMIN', 'ADMIN'].includes(session.user?.role ?? '');
  const [vin, setVin] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function post(path: 'quarantine' | 'release') {
    setBusy(true);
    setErr(null);
    setInfo(null);
    try {
      const body = path === 'quarantine' ? { vin, reason } : { vin, resolution: reason };
      const res = await api<{ count: number }>(`/ops/inventory/reconciliation/${path}${q}`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setInfo(`${path === 'quarantine' ? 'Quarantined' : 'Released'} ${res.count} row${res.count === 1 ? '' : 's'}. A release returns the unit to pending confirmation.`);
      await report.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Request failed');
    } finally {
      setBusy(false);
    }
  }

  const stores = report.data?.stores ?? [];
  return (
    <div className="page">
      <h1>Inventory reconciliation</h1>
      <p className="muted">
        Field verification from the stored feeds. Counts are listed units, not a claim that a vehicle is on the lot. A manual quarantine stays until an authorized release.
      </p>
      <ErrorNote error={err ?? report.error} />
      {info && <p className="small">{info}</p>}
      {!stores.length ? (
        <Empty>No feed rows in this scope.</Empty>
      ) : (
        stores.map((s) => (
          <Card key={s.locationId ?? 'store'} title={s.locationId ? `Rooftop ${s.locationId}` : 'Unassigned'}>
            <p className="small">
              {s.vehicles} listed · {s.reconciledBasic} basic-reconciled · {s.pending} pending · {s.notComputed} not computed · {s.withheldFromCustomers} quarantined · {s.missing} missing · {s.removed} removed
            </p>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Feed</th>
                  <th scope="col">Vehicles</th>
                  <th scope="col">Basic</th>
                  <th scope="col">Pending</th>
                  <th scope="col">In transit</th>
                  <th scope="col">Quarantined</th>
                </tr>
              </thead>
              <tbody>
                {s.feeds.map((f) => (
                  <tr key={f.feedSourceKey}>
                    <td>{f.feedSourceKey}</td>
                    <td>{f.vehicles}</td>
                    <td>{f.byDerivedStatus.RECONCILED_BASIC}</td>
                    <td>{f.byDerivedStatus.PENDING_RECONCILIATION}</td>
                    <td>{f.inTransit}</td>
                    <td>{f.withheldFromCustomers}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ))
      )}
      {report.data && <p className="muted small">As of {fmtDate(report.data.generatedAt)}</p>}
      {canWrite && (
        <Card title="Manual quarantine">
          <label className="small">
            VIN
            <input value={vin} onChange={(e) => setVin(e.target.value)} maxLength={17} />
          </label>
          <label className="small">
            Reason or release note
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
          </label>
          <button className="btn" type="button" disabled={busy || !vin.trim() || !reason.trim()} onClick={() => void post('quarantine')}>
            Quarantine
          </button>
          <button className="btn btn--ghost" type="button" disabled={busy || !vin.trim() || !reason.trim()} onClick={() => void post('release')}>
            Release
          </button>
        </Card>
      )}
    </div>
  );
}
