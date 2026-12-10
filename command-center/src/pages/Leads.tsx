import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { ago, fmtDate, useAsync } from '../hooks';
import { Badge, Card, Empty, ErrorNote } from '../ui';
import { statusLabel, statusTone as deliveryTone, type LeadDeliveryStatusMap } from '../deliveries/leadDeliveries';

const ACTIVE_STATUSES = ['OPEN', 'CONTACTED', 'QUALIFIED'] as const;
type ActiveStatus = (typeof ACTIVE_STATUSES)[number];

type LeadRow = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
  score: number;
  stage: string;
  status: string;
  source: string;
  crmSyncStatus: string;
  crmLastError: string | null;
  assignedUserId: string | null;
  interestedVin: string | null;
  updatedAt: string;
  location: { id: string; name: string; slug: string } | null;
  conversation: {
    id: string;
    externalKey: string;
    lastActivityAt: string | null;
    channel: string;
  } | null;
};

type AssignableUser = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: string;
  locationId: string | null;
};

function leadName(l: LeadRow) {
  return [l.firstName, l.lastName].filter(Boolean).join(' ') || 'Lead';
}

function staffLabel(u: AssignableUser) {
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ');
  return name ? `${name} (${u.role})` : `${u.email} (${u.role})`;
}

export function Leads({ locationId }: { locationId: string }) {
  const [status, setStatus] = useState<'' | ActiveStatus>('');
  const [assigningId, setAssigningId] = useState<string | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const qs = status ? `?status=${status}` : '';
  const { data, error, reload } = useAsync(() => api<LeadRow[]>(`/leads${qs}`), [qs]);
  const staffQs = locationId ? `?locationId=${encodeURIComponent(locationId)}` : '';
  const staff = useAsync(
    () => api<AssignableUser[]>(`/ops/users${staffQs}`),
    [staffQs],
  );

  // Where each lead is on its way to the store's CRM (latest delivery per lead). Replaces the
  // legacy crmSyncStatus flag, which said nothing about whether a lead was actually delivered.
  const deliveries = useAsync(
    () => api<LeadDeliveryStatusMap>(`/ops/leads/delivery-status${staffQs}`),
    [staffQs],
  );

  const staffById = useMemo(
    () => new Map((staff.data ?? []).map((u) => [u.id, u])),
    [staff.data],
  );

  const rows = useMemo(() => {
    const list = data ?? [];
    const active = list.filter((l) =>
      ACTIVE_STATUSES.includes(l.status as ActiveStatus),
    );
    const scoped = locationId
      ? active.filter((l) => !l.location || l.location.id === locationId)
      : active;
    return scoped.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }, [data, locationId]);

  const filtered = status
    ? rows.filter((l) => l.status === status)
    : rows;

  const assignLead = useCallback(
    async (leadId: string, assignedUserId: string | null) => {
      setAssignError(null);
      setAssigningId(leadId);
      try {
        const body = JSON.stringify({ assignedUserId });
        const locQs = locationId
          ? `?locationId=${encodeURIComponent(locationId)}`
          : '';
        await api(`/leads/${leadId}/assign${locQs}`, {
          method: 'PATCH',
          body,
        });
        await reload();
      } catch (e) {
        setAssignError(e instanceof Error ? e.message : 'Assign failed');
      } finally {
        setAssigningId(null);
      }
    },
    [locationId, reload],
  );

  return (
    <div className="page">
      <h1>Leads</h1>
      <p className="muted">
        Open pipeline from <code>GET /leads</code>. Assign owners via{' '}
        <code>PATCH /leads/:id/assign</code> (audited). Delivery shows how far each lead got toward the store’s CRM — accepted by the mail provider is
        not delivered, and only “CRM matched” means the CRM has it.
      </p>
      <div className="row">
        <select
          value={status}
          onChange={(e) => setStatus(e.target.value as '' | ActiveStatus)}
          aria-label="Lead status filter"
        >
          <option value="">All active (OPEN · CONTACTED · QUALIFIED)</option>
          {ACTIVE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button
          className="btn btn--ghost"
          type="button"
          onClick={() => {
            void reload();
            void deliveries.reload();
          }}
        >
          Refresh
        </button>
      </div>
      <ErrorNote error={error ?? assignError} />
      <ErrorNote error={staff.error} />
      <ErrorNote error={deliveries.error} />
      <Card title={`${filtered.length} lead${filtered.length === 1 ? '' : 's'}`}>
        {!filtered.length ? (
          <Empty>No active leads for this filter.</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Contact</th>
                <th>Stage</th>
                <th>Status</th>
                <th>Delivery to CRM</th>
                <th>Rooftop</th>
                <th>Assignee</th>
                <th>Updated</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {filtered.map((l) => (
                <tr key={l.id}>
                  <td>
                    <div>{leadName(l)}</div>
                    <div className="muted small">
                      {[l.phone, l.email].filter(Boolean).join(' · ') || 'No contact yet'}
                    </div>
                    {l.interestedVin && (
                      <div className="muted small">VIN {l.interestedVin}</div>
                    )}
                  </td>
                  <td>
                    <Badge tone={l.stage === 'HOT' ? 'bad' : l.stage === 'WARM' ? 'warn' : 'neutral'}>
                      {l.stage}
                    </Badge>
                    <span className="muted small"> · score {l.score}</span>
                  </td>
                  <td>
                    <Badge>{l.status}</Badge>
                  </td>
                  <td>
                    {(() => {
                      const d = deliveries.data?.[l.id];
                      if (!d) return <span className="muted small">{deliveries.loading ? '…' : deliveries.error ? 'Unknown' : 'No delivery'}</span>;
                      return (
                        <a href="#/lead-deliveries" title="Open lead deliveries">
                          <Badge tone={deliveryTone(d.status)}>{statusLabel(d.status)}</Badge>
                          {d.deliveryMode === 'sandbox' && <span className="muted small"> · test delivery</span>}
                        </a>
                      );
                    })()}
                  </td>
                  <td>{l.location?.name ?? '—'}</td>
                  <td>
                    <select
                      className="small"
                      value={l.assignedUserId ?? ''}
                      disabled={assigningId === l.id || staff.loading}
                      aria-label={`Assign ${leadName(l)}`}
                      onChange={(e) => {
                        const v = e.target.value;
                        void assignLead(l.id, v ? v : null);
                      }}
                    >
                      <option value="">Unassigned</option>
                      {(staff.data ?? []).map((u) => (
                        <option key={u.id} value={u.id}>
                          {staffLabel(u)}
                        </option>
                      ))}
                      {l.assignedUserId && !staffById.has(l.assignedUserId) && (
                        <option value={l.assignedUserId}>
                          {l.assignedUserId} (not in list)
                        </option>
                      )}
                    </select>
                  </td>
                  <td className="muted small" title={fmtDate(l.updatedAt)}>
                    {ago(l.updatedAt)}
                  </td>
                  <td>
                    {l.conversation?.id ? (
                      <a href={`#/inbox?conversation=${l.conversation.id}`}>Conversation</a>
                    ) : (
                      <span className="muted small">No thread</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
