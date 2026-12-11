# Owner action center

Only items that engineering cannot finish. Nothing here is a code task.

| # | Action | Where | Config / case | Permission | Dealerships | Unlocks | How to verify |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Approve production for the backend pull request after CI is green | GitHub `AMQUR/amqur-backend` environment `production` on `deploy.yml` | Release of PR #70 | Owner of the `production` environment | All five stores plus the group site | The integrated backend | Railway deployments for backend and worker match the merge commit. `/api/health` ready. `/api/ops/system-status` returns 401 without a token |
| 2 | Review the open handoffs in Command Center. Do not bulk-close them | Command Center, Inbox / queues, after the release | Rows flagged `needsManagerReview` (the 25 open, unnotified handoffs) | Store manager for that rooftop, or admin | Jeep North 7, INFINITI 7, Chevy 5, CDJR South 3, group 2, Nissan 1 | A human has seen each handoff | Each row has an acknowledgement or a resolution note. No customer message is sent by the review |
| 3 | Set a verified escalation recipient per store, or leave alerts in-app only | Command Center, after release | `EscalationRecipient` or `Location.escalationRecipients` | Admin for that tenant | Each store that should receive handoffs | External handoff notification | A test handoff shows `SENT` or stays `NOT_SENT` with reason `in_app_only_no_verified_recipient` |
| 4 | Set the alert webhook, or leave it unset | Worker env `OPS_ALERT_WEBHOOK_URL`, or Command Center alert destinations | `OPS_ALERT_WEBHOOK_URL` | Super admin | Platform | External ops pages | The alert center still lists incidents when the variable is unset |
| 5 | Give the worker a Resend key that can read message status, and set the webhook signing secret | Railway worker + API env | `RESEND_API_KEY` (read), `RESEND_WEBHOOK_SECRET` | Someone who can set Railway variables | All stores that send ADF | `DELIVERED` / bounce evidence. Provider acceptance still is not Tekion receipt | A delivery moves past `ACCEPTED` only when Resend reports delivery or bounce |
| 6 | Add verified service and parts lead addresses | Command Center lead routes | `LeadDeliveryRoute` department SERVICE and PARTS | Admin | Each store | Service and parts ADF | Route shows verified. A test inquiry is not sent until the route is verified |
| 7 | Confirm each store's earlier test ADF in Tekion | Tekion CRM | No new config name | Store CRM admin | Chevy, Nissan, INFINITI, CDJR South, Jeep North | Honest `CRM_MATCHED` only after that confirmation | A delivery row may move to `CRM_MATCHED` only with a Tekion reference |
| 8 | Tekion API scope | Tekion APC | Vendor authorization | Tekion partner admin | All five | CRM lookup, status sync, appointments through the connector | Connector status stays `BLOCKED` until a sandbox call succeeds. Do not invent credentials |
| 9 | vAuto case 08436518 | vAuto support | Case `08436518` | Account owner | All five feeds | A vendor definition of availability. Until then, units stay listed, not available | No customer reply says in stock, and no price is shown, while the case is open |
| 10 | Remove the second chat (CarCode) | DealerOn / the site vendor for Chevrolet, Nissan, and CDJR South | Site script, not an AMQUR variable | Website admin | Dial Chevy, Dial Nissan, Dial CDJR South | One chat on the page | Those three sites load only the AMQUR widget |
| 11 | Restore one backup into an isolated database and record that it opened | Railway Postgres | Schedule is already DAILY + WEEKLY. Baseline `baseline-20261210-final-mission` completed | Railway project admin | All tenants in that database | Proof the backup can be restored | A restore log that names the isolated database and a successful connect. Do not restore over production |

Direct links:

- Pull request: https://github.com/AMQUR/amqur-backend/pull/70
- Production approval appears on the `deploy.yml` run after merge, in the `production` environment
- Widget production commit (unchanged): `0d72b6a` on `feat/amqur-unified-sales-desk`
