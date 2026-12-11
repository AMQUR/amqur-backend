# AMQUR — Final Production Readiness

As of 2026-12-11. Production is still the 2026-12-10 release. PR #70
(`feat/closure-integration`) holds the six closure workstreams and is not production
until CI is green and an owner approves `deploy.yml`. Statuses: `LIVE VERIFIED`,
`SANDBOX VERIFIED`, `DEMO`, `BLOCKED`, `NOT TESTED`.

The score table below is the 2026-12-10 baseline. Do not read it as the PR #70 score.
The release note at the end of this file is the current one.

## 1. Scores

|                           | Score        | Basis                                                                             |
| ------------------------- | ------------ | --------------------------------------------------------------------------------- |
| Engineering completeness  | **82 / 100** | Code, tests and release tooling that exist in the repositories, including PR #69. |
| Live production readiness | **66 / 100** | What a customer or store employee can rely on in production today.                |

| Area (weight)                           | Engineering | Live | Why not full marks                                                                                                                                 |
| --------------------------------------- | ----------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat truthfulness and conversation (20) | 17          | 13   | Guard fixes are in PR #69, not yet in production. Live EN/ES evaluation of the new guards has not run.                                             |
| Inventory for five stores (15)          | 12          | 11   | Ten feeds import every ~30 min. Every unit is still `PENDING_RECONCILIATION`, so replies say "listed", with no price, photo or availability claim. |
| Lead capture and delivery (15)          | 12          | 9    | ADF e-mail reaches `ACCEPTED`. `DELIVERED` and `CRM_MATCHED` cannot be observed yet. Sales route only; no service or parts address.                |
| CRM Workforce (10)                      | 6           | 2    | Read and write adapters to Tekion are `BLOCKED`. The engine runs in production with nothing to act on.                                             |
| Staff console and admin (10)            | 7           | 6    | No screens for dealership records, feature flags, widget branding or lead routes.                                                                  |
| Security and privacy (10)               | 9           | 7    | Auth hardening is in PR #69. e2e proof of the MFA paths runs in CI only.                                                                           |
| Infrastructure and release (10)         | 9           | 9    | Daily and weekly database backups now on. No external uptime monitor.                                                                              |
| Monitoring and analytics (5)            | 4           | 1    | Watchdog and status view are in PR #69. No alert destination is configured.                                                                        |
| Multi-client reuse (5)                  | 2           | 2    | Dealer directory and vAuto feed map are hard-coded to Dial.                                                                                        |

## 2. What is running in production

| Component                          | Version                                                 | Status                                                                  |
| ---------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------- |
| Backend API (`backend-production`) | `bec02ce` (PR #68)                                      | LIVE VERIFIED                                                           |
| Worker (`worker-production`)       | `bec02ce`                                               | LIVE VERIFIED                                                           |
| Widget (`widget-production`)       | `0d72b6a`, release `widget-prod-20261210-pr31-0d72b6a`  | LIVE VERIFIED (version, health, bundle content)                         |
| Postgres                           | latest migration `20261205191500_vauto_source_receipts` | LIVE VERIFIED; backups DAILY + WEEKLY, manual baseline taken 2026-12-10 |
| Backend PR #69 (this branch)       | `feat/final-completion`                                 | NOT RELEASED. Needs CI, staging, then owner approval in `deploy.yml`.   |

Widget rollback: Railway deployment `426ba53e` (commit `4477475`).
Backend rollback: redeploy `bec02ce` through `deploy.yml`; the PR #69 migration is additive and
can stay in place.

## 3. The five stores

All five load the production widget with their own tenant. North and South CDJR are separate
tenants with separate feeds and lead routes.

| Store                      | Inventory (new / used listed) | Lead capture | ADF delivery | Finance, appointments, service, parts, SMS |
| -------------------------- | ----------------------------- | ------------ | ------------ | ------------------------------------------ |
| Dial Chevrolet of Chicago  | 149 / 67                      | on           | `ACCEPTED`   | off                                        |
| Dial Nissan of Chicago     | 220 / 71                      | on           | `ACCEPTED`   | off                                        |
| INFINITI of Chicago        | 57 / 37                       | on           | `ACCEPTED`   | off                                        |
| Dial CDJR of Chicago South | 46 / 104                      | on           | `ACCEPTED`   | off                                        |
| Jeep of Chicago North      | 96 / 102                      | on           | `ACCEPTED`   | off                                        |

Counts are from 2026-12-10 and change with every import. The group site (dialdifference.com)
has inventory and lead capture off by design and routes visitors to a store.

Inventory wording stays "listed". The assistant does not state price, availability, stock or
photos, because no unit has been reconciled against a system of record.

## 4. Provider and integration status

| Integration                    | Status                      | Note                                                                                                                           |
| ------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| vAuto SFTP, ten feeds          | LIVE VERIFIED               | Independent of the Google Vehicle Listing Ads exports; nothing in that pipeline was touched.                                   |
| ADF/XML lead e-mail via Resend | LIVE VERIFIED to `ACCEPTED` | Nine deliveries, all sales. Delivery to the inbox and CRM match are not observable with the current key.                       |
| Tekion CRM (read and write)    | BLOCKED                     | No API scope. Tekion remains the system of record; leads reach it by ADF e-mail only.                                          |
| Appointments                   | BLOCKED                     | No authoritative scheduler connection, so no appointment is ever confirmed by the assistant.                                   |
| Finance calculator, payments   | off                         | Flags off on every tenant.                                                                                                     |
| SMS, voice                     | off                         | No consent programme or sender registration.                                                                                   |
| Human handoff                  | LIVE, partly                | An escalation is recorded and routed by ADF. There is no staff notification channel: 25 open escalations have notified nobody. |
| Ops alert webhook              | NOT CONFIGURED              | `OPS_ALERT_WEBHOOK_URL` unset on API and worker.                                                                               |
| LLM providers                  | LIVE VERIFIED               | Unchanged in this work.                                                                                                        |

## 5. What PR #69 adds

- **Staff auth:** MFA gate by handler, session revocation on enrolment, current-code check on
  re-enrolment, atomic attempt limits, path-only access logs, tenant-scoped canary invites,
  tighter user creation.
- **Chat:** Spanish and clause-scoped reply guards, sourced-figure rule for payments and
  prices, "listed" wording in the tool lane, true counts with new/used split, lead reply that
  follows the real delivery outcome, bounded LLM attempts.
- **Operations:** watchdog for dead or stale deliveries, un-notified handoffs, stale feeds and
  worker liveness; `GET /ops/system-status`; delivery status on the Leads page; corrected
  overview metrics; sweeper for CRM Workforce actions stuck mid-send (it never resends).
- **Migration:** `20261209090000_ops_state_and_delivery_checked_at`, additive.

Details and thresholds: `docs/OBSERVABILITY.md`.

## 6. Verification evidence

| Check                                                                       | Result                                      |
| --------------------------------------------------------------------------- | ------------------------------------------- |
| Backend unit tests (PR #69)                                                 | 221 suites, 2,319 tests pass                |
| Backend typecheck, lint, build, Command Center build                        | pass (lint: 0 errors, 5 old warnings)       |
| Backend e2e and migration on an empty database                              | CI only; not runnable locally (no Docker)   |
| `npm audit --omit=dev`                                                      | 0 vulnerabilities                           |
| Widget unit and sandbox e2e (five viewports)                                | 75 / 75 pass; CI green on PR #31            |
| Seven sites load the production embed with the right tenant                 | verified 2026-12-10                         |
| vAuto feeds                                                                 | 10 / 10 succeeded on the last cycle checked |
| Live EN/ES conversation evaluation of PR #69                                | NOT TESTED; runs on staging after CI        |
| Command Center screens in a browser (status card, Leads column, MFA prompt) | NOT TESTED                                  |

## 7. Known gaps

- The synthetic-traffic filter reads a marker that nothing writes yet, so test conversations
  are still counted with real ones.
- Missing metrics are shown as unknown in the console; the per-tenant token budget is not
  watched (the USD caps are).
- Feed-stale alert default is three hours. The real export cadence per feed is not confirmed,
  so the threshold may need raising.
- Cross-conversation lead de-duplication is not built. It needs a product decision: merging
  would stop a second inquiry from the same person reaching the store.
- Widget follow-ups not done: route re-check on single-page navigation, open-state
  persistence, header language toggle, on-screen keyboard viewport handling.
- CarCode chat scripts still load on the Chevrolet, Nissan and CDJR South sites alongside
  AMQUR.

## 8. External dependencies

Each needs an account owner or vendor; none can be completed from the codebase.

| #   | Needed                                                                                  | Who                      | Unblocks                                              |
| --- | --------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------- |
| 1   | Approve the production step of `deploy.yml` for PR #69 after staging passes             | Owner (GitHub)           | Everything in section 5 going live                    |
| 2   | Resend key with read access, or a Resend delivery webhook, stored as a Railway variable | Owner (Resend, Railway)  | `DELIVERED` status and bounce detection               |
| 3   | An https alert destination set as `OPS_ALERT_WEBHOOK_URL` on API and worker             | Owner                    | Alerts leaving the logs                               |
| 4   | Recipients for handoff notifications, and a review of the 25 open escalations           | Owner and store managers | Real human handoff                                    |
| 5   | Service and parts lead addresses per store                                              | Store managers           | Non-sales lead routing                                |
| 6   | Confirmation in Tekion that the test leads arrived and matched, per store               | Store CRM admins         | `CRM_MATCHED`                                         |
| 7   | Tekion API scope (APC)                                                                  | Tekion                   | CRM Workforce reads and writes, appointments          |
| 8   | vAuto case 08436518                                                                     | vAuto                    | Reconciled availability, then price and photo display |
| 9   | Removal of CarCode scripts on three sites                                               | DealerOn / site vendor   | One chat per site                                     |

## 9. Operating notes

- Releases are pull requests to `main`. `deploy.yml` deploys staging, then waits for owner
  approval before production. Run `scripts/release/verify-lineage.sh` immediately before any
  manual deploy; manual `railway up` on the backend is break-glass only.
- The widget ships from `feat/amqur-unified-sales-desk` to `widget-production`, separately
  from the backend.
- Several sessions share the Railway project. Tell them before deploying.
- `/api/version` reports a variable, not the running image. Confirm a release from Railway's
  deployment record.
- Inventory rollback is per tenant: set `featureFlags.inventory` to `false`.
- Do not change the vAuto worker variables without telling whoever owns the feed work.

## 10. PR #70 (2026-12-11) — not released

Integrated on `feat/closure-integration`: client configuration, test-traffic markers, lead dedupe (phone and email both required), Resend webhook lifecycle, escalation queue, internal alerts, field-level inventory reconciliation, Tekion connector contract. Command Center pages: Clients, Alert center, Inventory reconciliation, delivery diagnostics on Lead deliveries.

Production remains `acb6214` (API deployment `ec171eb2`, worker `a8f5d279`) until this pull request merges and an owner approves production. Widget production remains `0d72b6a` on `feat/amqur-unified-sales-desk`. This pull request does not change the widget.

`ServiceInquiry` is in the schema and migration. No chat or staff writer calls it yet. Service requests continue through the existing appointment record, which stays `REQUESTED` until a person confirms.
