# Dial Difference vAuto backend release

## Target and release boundary

| Resource | Railway ID |
|---|---|
| Project amqur-platform-staging | `e4d54510-bbc0-45bc-9d5b-a19a5ad5132c` |
| Staging environment | `b58a4e5f-e8ad-4620-bc41-4874887c788e` |
| Staging backend | `a7adf0dd-01ea-4273-a616-cc95f3a63673` |
| Staging worker | `9a8e3735-ebca-4093-b2ef-e2a791906477` |
| Production environment | `86699964-7293-4486-96c9-5e1f6860711d` |
| Production backend | `a118afd4-78a3-4d47-ba46-4d7330d498a1` |
| Production worker | `958c1471-c5e6-4b1c-a68e-5510f3fe0965` |
| Production Postgres-1bjE | `4e94bb63-f184-4309-abbc-1db490d4999a` |

The reviewed candidate is the approved CI-green commit from [PR #61](https://github.com/AMQUR/amqur-backend/pull/61). Record its full SHA and the actual current deployment IDs in the release authorization. The December 5 production baselines were backend `09c8caf6-d4e6-47a6-bcb3-003a6f411250` and worker `a5f04830-7145-4dc8-b947-43ba2e39a90e`, both at `34270c6`. Follow [release governance](../crm-workforce/RELEASE_GOVERNANCE.md) for lineage checks and rollback.

## Readiness requirements

1. Obtain the vendor's field dictionary for the ten exports. The staging sample had blank Availability and literal `R` Disposition in every row. The catalog remains `PENDING_RECONCILIATION` until an approved availability mapping can be implemented and tested.
2. Obtain the vendor's per-feed recurrence, timezone, expected delivery window, delay/retry behavior, holiday exceptions, and source timestamp semantics. Use the maximum confirmed inter-delivery window plus vendor lateness allowance and a bounded polling margin to propose `AMQUR_VAUTO_MAX_SOURCE_AGE_MINUTES`. Validate the threshold in staging using actual delivery times and simulated delays. Preserve the 30-minute AMQUR polling interval. Source age and permission to publish are independent controls.
3. Confirm server-side permissions for the dedicated AMQUR reader from an authorized SFTPGo administrative view. Provision the five protected SFTP settings on the production worker with ingestion disabled. Keep the pinned ED25519 key `SHA256:RB74t0jOln5yBXsa35xeTZgIfpynQSiTKnn0xzHK11Y`. Verify host-key validation, authentication, and listing for the authorized directories from the actual production worker using a read-only task. Record only tenant-safe aggregate metadata.
4. Use a fresh encrypted logical database backup before the release window. Validate its digest and restore it into an isolated PostgreSQL instance. Compare same-snapshot counts for migrations, inventory, tenants, CRM, consent and audit tables. Verify key custody and the delegated native backup schedule or approved off-volume retention separately.
5. Obtain the approved HTTPS operations destination. Store the endpoint only as a secret. Confirm an actual staging event arrives at the intended destination, then record a production alert-routing approval. Verify storage alerts via the approved Railway or monitoring control plane.
6. Confirm final CI, owner approval for revision, scopes and timing, and the named rollback operator. The approval must separately authorize the migration, worker credential provisioning, the one-rooftop canary and each scope expansion.

## Staged activation

1. Capture the live release stamps, environment/service IDs, production backup and restore receipts, current feed runs, and tenant inventory counts. Confirm reader, authority, and publication switches are locked off.
2. With scoped approval, deploy the reviewed backend and worker with vAuto ingestion disabled. Apply `20261205191500_vauto_source_receipts` once via the governed backend migration. The migration adds nullable source modification, download and validation timestamps to `InventoryImportRun`. Verify both releases and unchanged unrelated inventory. Leave general HTTPS sync disabled.
3. After approving credentials and paging, use a read-only production-worker probe. Verify host pin and ten authorized listings. Validate the designated first rooftop's source files and compare counts, missing vehicles and overlap with existing sources before authorizing a write. Required metadata includes checksum, timestamp and scoped ownership evidence.
4. Begin with only the approved rooftop's New and Used feed keys. For example, a Jeep North canary uses `AMQUR_VAUTO_SFTP_SOURCE_KEYS=jeep_north/new,jeep_north/used`. Set `AMQUR_VAUTO_SFTP_ENABLED=true` on the worker only and retain `AMQUR_VAUTO_SFTP_POLL_MS=1800000`. Hosted production requires an explicit canonical feed list. Keep `INVENTORY_SYNC_ENABLED`, `AMQUR_VAUTO_PUBLISH_AVAILABILITY`, `AMQUR_VAUTO_PUBLISH_PRICES` and `AMQUR_VAUTO_PUBLISH_PHOTOS` false.
5. Confirm exactly two expected batches and reconcile DealerId, rooftop, condition, VIN and stock, checksum, export time, and row counts. Verify zero unrelated writes and zero unapproved customer facts. Recheck the next 30-minute poll for duplicate handling. Observe at least one genuinely new vendor export before approving expansion. Any unknown, stale, conflicting or incomplete snapshot must leave existing accepted rows intact.
6. Expand one approved rooftop at a time using exact keys from the [feed map](../../src/integrations/vauto/dial-difference-feed-map.ts). Price, photo and stock publication each require their own acceptance and release. Keep the separate vehicle ad exports, CRM workflows, and customer surfaces outside this release scope.

## Rollback and validation

Disable `AMQUR_VAUTO_SFTP_ENABLED` on the production worker as the first action. Keep publication controls off. Recheck scheduler logs, shared database state and worker/backend release stamps, then roll back the approved deployments if necessary. The receipt migration is additive and can stay applied. For data correction, restore to a separate instance, diff scope and pre-existing row digests, then obtain explicit approval for any selective reconciliation or cutover. Avoid replacing the production database or undoing unrelated customer activity.

Stop rollout or expansion on wrong-scope writes, a failed backup or alert, a source-to-catalog mismatch, unexplained batch failure, stalled polling or any unapproved customer fact.
