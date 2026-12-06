/**
 * Who would actually receive a customer's "let me talk to a person" request.
 *
 * The `handoff` capability flag only says the feature is allowed. A request is worth taking
 * only when something delivers it to a person. Today that is the CRM webhook alone: escalations
 * persisted without it reach no one (no staff watch the inbox and no alert is sent), so they
 * must not be offered to the customer as a way to reach the team.
 *
 * Per-store email delivery to Location.escalationRecipients is a separate, approval-gated
 * change (D2): it needs its own SENT-vs-DELIVERED status, retry, and incident-report rules.
 */

export type HandoffReceiver = { kind: 'webhook' } | null;

export function resolveHandoffReceiver(input: {
  webhookUrl?: string | null;
}): HandoffReceiver {
  return input.webhookUrl?.trim() ? { kind: 'webhook' } : null;
}

export function handoffReceiver(): HandoffReceiver {
  return resolveHandoffReceiver({ webhookUrl: process.env.CRM_WEBHOOK_URL });
}
