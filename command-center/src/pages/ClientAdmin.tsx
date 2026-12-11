import { useState } from 'react';
import { api } from '../api';
import { useAsync } from '../hooks';
import { Badge, Card, Empty, ErrorNote } from '../ui';

type ClientRow = {
  id: string;
  slug: string;
  name: string;
  status: string;
  tenants: Array<{ id: string; slug: string; name: string }>;
};
type Dealership = {
  id: string;
  slug: string;
  name: string;
  directorySource: string;
  profile: { displayName: string; rooftopId: string; verified: boolean } | null;
};
type FlagRow = { flag: string; default: boolean; prerequisite: string | null };
type Flags = {
  tenant: Record<string, unknown>;
  effective: Record<string, boolean>;
  catalog: FlagRow[];
};

export function ClientAdmin() {
  const clients = useAsync(() => api<ClientRow[]>('/ops/config/clients'), []);
  const dealerships = useAsync(() => api<Dealership[]>('/ops/config/dealerships'), []);
  const flags = useAsync(() => api<Flags>('/ops/config/feature-flags'), []);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function setFlag(flag: string, value: boolean) {
    setBusy(flag);
    setErr(null);
    try {
      await api('/ops/config/feature-flags', {
        method: 'PATCH',
        body: JSON.stringify({ scope: 'tenant', flags: { [flag]: value } }),
      });
      await flags.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Flag update was refused');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page">
      <h1>Clients</h1>
      <p className="muted">
        Dealership identity, origins and flags come from the database. Turning a flag on still requires its data source, route and consent checks.
      </p>
      <ErrorNote error={err ?? clients.error ?? dealerships.error ?? flags.error} />
      <Card title="Clients">
        {!clients.data?.length ? (
          <Empty>No client record is visible for this account.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Client</th>
                <th scope="col">Status</th>
                <th scope="col">Dealerships</th>
              </tr>
            </thead>
            <tbody>
              {clients.data.map((c) => (
                <tr key={c.id}>
                  <td>
                    {c.name}
                    <div className="muted small">{c.slug}</div>
                  </td>
                  <td><Badge tone={c.status === 'ACTIVE' ? 'ok' : 'warn'}>{c.status}</Badge></td>
                  <td>{c.tenants.map((t) => t.name).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Dealership directory">
        {!dealerships.data?.length ? (
          <Empty>No dealership profile is stored yet. The five live stores keep their existing configuration until a profile is saved.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Store</th>
                <th scope="col">Rooftop</th>
                <th scope="col">Verified</th>
              </tr>
            </thead>
            <tbody>
              {dealerships.data.map((d) => (
                <tr key={d.id}>
                  <td>{d.profile?.displayName || d.name}</td>
                  <td>{d.profile?.rooftopId || d.slug}</td>
                  <td>{d.profile?.verified ? 'Yes' : d.directorySource}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Feature flags">
        {!flags.data ? (
          <Empty>Flags are loading.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Flag</th>
                <th scope="col">Effective</th>
                <th scope="col">Prerequisite</th>
                <th scope="col">Tenant value</th>
              </tr>
            </thead>
            <tbody>
              {flags.data.catalog.map((row) => {
                const on = flags.data?.effective?.[row.flag] === true;
                const stored = flags.data?.tenant?.[row.flag];
                return (
                  <tr key={row.flag}>
                    <td>{row.flag}</td>
                    <td><Badge tone={on ? 'ok' : 'neutral'}>{on ? 'On' : 'Off'}</Badge></td>
                    <td className="small">{row.prerequisite ?? '—'}</td>
                    <td>
                      <button
                        className="btn btn--ghost"
                        type="button"
                        disabled={busy === row.flag}
                        onClick={() => void setFlag(row.flag, !on)}
                      >
                        {busy === row.flag ? 'Saving' : on ? 'Turn off' : 'Turn on'}
                      </button>
                      <span className="muted small"> stored {stored === undefined ? 'default' : String(stored)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
