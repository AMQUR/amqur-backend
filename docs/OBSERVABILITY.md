# Observability

- **Correlation:** `RequestIdInterceptor` sets/propagates `X-Request-Id`; outbox events carry ids; scheduler calls pass `correlationId`.
- **Errors:** Sentry-compatible instrumentation (`src/observability/instrument.ts`), active when `ERROR_MONITORING_DSN` is set (B-12).
- **Metrics:** `GET /api/metrics` (ADMIN) counters, including:
  - chat: `chat.requests`, `chat.latency_ms_total`, `chat.intent_failure.*`, `chat.grounding.sanitized`, `chat.safety_urgent`, `chat.sensitive_data_redacted`, `chat.redteam.*`
  - LLM: `ai.llm.success|failure.{provider}.{reason}`, `ai.llm.circuit_open.*`, `ai.llm.latency_ms_total`, `ai.llm.tokens_in|out`
  - outbox: `outbox.claimed|published|retry|dead`
  - appointments: `appointments.requested|provider_confirmed|provider_failed|rescheduled|canceled`
  - CRM: `crm.tekion.enqueued`, `crm.tekion.gated.{reason}`
  - messaging: `messaging.queued|sent|suppressed.{reason}`, `messaging.webhook.bad_signature`
  - inventory: `inventory.hit|miss`
- **Business events:** `AnalyticsEvent` taxonomy (`conversation_start`, `message_sent`, `inventory_search`, `inventory_result`, `vehicle_view`, `payment_estimate`, `trade_submitted`, `finance_started`, `credit_link_offered|clicked`, `appointment_requested`, `service_appointment_requested`, `appointment_rescheduled|canceled`, `parts_request_submitted`, `lead_captured`, `handoff_requested`, `knowledge_hit|miss`) — no PII properties.
- **Dashboards:** Command Center Today (engagement / outcomes / technical / AI quality) and Integrations.
- **Health:** `/api/health/live`, `/api/health` (DB required; Redis degraded allowed), `/api/version`.
- **Logs:** structured Nest logs; use `redactForLog` for any external payload.

Next step when a metrics backend is chosen: export counters via OpenTelemetry (call sites unchanged).

## Ops watchdog

`OpsWatchdogService` (`src/operations/ops-watchdog.service.ts`) runs every 5 minutes in the **worker**
(the process where `OUTBOX_PROCESSOR_ENABLED` is not `false`) and writes the worker heartbeat on every tick.
API replicas only check that heartbeat. State and alert cooldowns live in the `OpsState` table, so they
survive restarts and are shared between the worker and the API.

| Condition code | Severity | Raised when | Threshold env (default) |
| --- | --- | --- | --- |
| `lead_delivery.dead` | critical | a lead delivery stopped retrying in the last 24 h | — |
| `lead_delivery.failed` | warning | a lead delivery is `FAILED` in the last 24 h | — |
| `lead_delivery.blocked` | warning | a lead delivery is `BLOCKED` in the last 24 h | — |
| `lead_delivery.accepted_not_delivered` | warning | a live Resend delivery is still only `ACCEPTED` (accepted by the mail provider is not delivered) | `OPS_WATCHDOG_ACCEPTED_STALE_HOURS` (2) |
| `lead_delivery.monitor_unavailable` | warning | the Resend key cannot read message status (401/403) — "Delivery monitoring unavailable" | — |
| `outbox.dead` | warning | outbox events are `DEAD` | — |
| `escalation.unnotified` | critical | an open handoff has had nobody notified | `OPS_WATCHDOG_ESCALATION_UNNOTIFIED_MINUTES` (15) |
| `inventory.feed_stale` | warning | an expected vAuto feed has no successful run | `OPS_WATCHDOG_FEED_STALE_HOURS` (3) |
| `llm.budget_exhausted` | critical | the global or a tenant's daily LLM USD cap is reached | existing LLM budget settings |
| `llm.circuit_open` | warning | a provider circuit is open | — |
| `worker.heartbeat_stale` | critical | the worker has not ticked | `OPS_WATCHDOG_HEARTBEAT_STALE_MINUTES` (15) |

Other settings: `OPS_WATCHDOG_ENABLED` (default `true`), `OPS_WATCHDOG_REALERT_MINUTES` (default 60; values below 60 are raised to 60).

- **Dedupe:** at most one alert per condition + tenant (+ feed/provider) per re-alert window. Delivery
  conditions re-alert inside the window only when newer rows appear. A failed webhook post releases the
  claim, so the next tick retries.
- **No PII:** alerts and log lines carry the tenant slug, counts, record ids and ages only.
- **Without a webhook:** each condition is still logged once per window as one structured WARN line,
  `ops_condition {json}`, and is listed by the system-status endpoint below.
- **Feed caveat:** an unchanged vendor export writes no new import run. Keep
  `OPS_WATCHDOG_FEED_STALE_HOURS` above the vendor's real export cadence, or the feed will be reported
  stale while healthy.
- **Not covered:** the per-tenant daily *token* budget is not exposed by the router and is not checked.

### Setting `OPS_ALERT_WEBHOOK_URL`

Set it on **both** the API and the worker service to an `https://` incoming-webhook URL (Slack, Teams,
PagerDuty events, …). No credentials in the URL's user-info and no fragment. Treat it as a secret: keep it
in the platform's secret store, never in Git. Unset means no outbound alerts (log + endpoint only).
After setting it, `GET /api/ops/system-status` shows `alerting.webhookConfigured: true`.

## System status

`GET /api/ops/system-status` — ADMIN and MANAGER see their own dealership (optionally `?locationId=`);
SUPER_ADMIN sees all tenants unless `?tenantId=` is given. Returns the running version and commit, DB and
Redis readiness, worker heartbeat age, last successful run per inventory feed, lead-delivery counts by
status (7 days) with the oldest unfinished one, delivery-monitor state, open handoffs nobody was notified
about, dead outbox events and the open watchdog conditions. The Command Center Home page shows it as the
"System status" card. Delivery states are reported separately — queued, sent, accepted by the mail
provider, delivered and CRM matched are different things and are never summed into "success".

`GET /api/ops/leads/delivery-status` returns the latest delivery per lead for the Leads page.

## Resend delivery monitor

Checks `ACCEPTED` deliveries least-recently-checked first (`LeadDelivery.providerCheckedAt`), so one
old row can no longer starve the rest. When Resend answers 401/403 the monitor logs one WARN per hour and
records `unauthorized` in `OpsState` (`resend.delivery_monitor`); the watchdog and system status read it.
Fix: give the worker a Resend key with read access.

## Synthetic traffic

Monitors and smoke tests are excluded from the ops overview and the lead funnel when marked:
`Conversation.state.synthetic === true` or `AnalyticsEvent.properties.synthetic === true`. Pass
`?includeSynthetic=true` to `GET /api/ops/overview` or the funnel endpoint to count them; responses carry
`syntheticExcluded`. Cost: one indexed conversation lookup per request (capped at 2000 ids), no new index.
A valid test-run token stamps `isSynthetic` at creation. Heuristics do not. Staff classification is audited.

## CRM Workforce stuck actions

The worker moves actions left in `EXECUTING` longer than `CRM_WORKFORCE_EXECUTING_LEASE_MS`
(default 600000, minimum 120000) to `UNCERTAIN`; the existing reconcile reads back before any resend.

## Closure surfaces (PR #70, not production until `deploy.yml` approves it)

- `GET /api/ops/alerts` is the internal alert center. It works with no external webhook. `GET /api/ops/alerts/watchdog-health` is `SUPER_ADMIN` only. Manager and staff tokens must carry a location id.
- Outbound alert webhooks use `safe-webhook`: HTTPS, no redirects, and a wall-clock deadline for the whole attempt.
- `POST /api/webhooks/resend` applies signed provider events. Provider `ACCEPTED` is not dealership receipt and is not Tekion ingestion.
- Watchdog also raises `lead_delivery.destination_needs_review`, `escalation.sla_breached`, `escalation.notification_failed`, and `escalation.no_verified_recipient`.
