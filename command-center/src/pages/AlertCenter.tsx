import { useState } from 'react';
import { api, session } from '../api';
import { fmtDate, useAsync } from '../hooks';
import { Badge, Card, Empty, ErrorNote } from '../ui';

type AlertRow = {
  id: string;
  code: string;
  severity: string;
  summary: string;
  status: string;
  scope: string;
  locationId: string | null;
  lastSeenAt: string;
  occurrenceCount: number;
};
type AlertPage = { alerts: AlertRow[]; nextCursor: string | null };

export function AlertCenter() {
  const role = session.user?.role ?? '';
  const canAct = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'].includes(role);
  const list = useAsync(() => api<AlertPage>('/ops/alerts?status=ACTIVE&limit=50'), []);
  const health = useAsync(
    () => (role === 'SUPER_ADMIN' ? api<Record<string, unknown>>('/ops/alerts/watchdog-health') : Promise.resolve(null)),
    [role],
  );
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  async function act(id: string, kind: 'acknowledge' | 'resolve') {
    setBusy(id + kind);
    setErr(null);
    try {
      await api(`/ops/alerts/${id}/${kind}`, {
        method: 'POST',
        body: kind === 'resolve' ? JSON.stringify({ note }) : undefined,
      });
      await list.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  }

  const rows = list.data?.alerts ?? [];
  return (
    <div className="page">
      <h1>Alert center</h1>
      <p className="muted">
        Internal incidents only. Nothing on this page contacts a customer. An external webhook is optional; the list works without one.
      </p>
      <ErrorNote error={err ?? list.error} />
      {role === 'SUPER_ADMIN' && health.data && (
        <Card title="Watchdog">
          <p className="small">
            Last tick {health.data.lastTickAt ? fmtDate(String(health.data.lastTickAt)) : 'none'}
            {health.data.lastTickAgeSeconds != null ? ` (${String(health.data.lastTickAgeSeconds)}s ago)` : ''}
          </p>
        </Card>
      )}
      <Card title="Open incidents">
        {!rows.length ? (
          <Empty>No active incidents in your scope.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Severity</th>
                <th scope="col">Code</th>
                <th scope="col">Summary</th>
                <th scope="col">Scope</th>
                <th scope="col">Seen</th>
                {canAct && <th scope="col">Action</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id}>
                  <td><Badge tone={a.severity === 'CRITICAL' || a.severity === 'ERROR' ? 'bad' : 'warn'}>{a.severity}</Badge></td>
                  <td className="small">{a.code}</td>
                  <td>{a.summary}</td>
                  <td className="small">{a.scope}{a.locationId ? ` ${a.locationId}` : ''}</td>
                  <td className="small">{fmtDate(a.lastSeenAt)} · {a.occurrenceCount}</td>
                  {canAct && (
                    <td>
                      {a.status !== 'ACKNOWLEDGED' && a.status !== 'RESOLVED' && (
                        <button className="btn btn--ghost" type="button" disabled={busy === a.id + 'acknowledge'} onClick={() => void act(a.id, 'acknowledge')}>
                          Acknowledge
                        </button>
                      )}
                      <button className="btn btn--ghost" type="button" disabled={busy === a.id + 'resolve' || note.trim().length < 3} onClick={() => void act(a.id, 'resolve')}>
                        Resolve
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {canAct && (
          <label className="small">
            Resolution note
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </label>
        )}
      </Card>
    </div>
  );
}
