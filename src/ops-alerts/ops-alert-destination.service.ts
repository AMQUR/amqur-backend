import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { SecretVaultService } from '../integrations/core/secret-vault.service';
import { signWebhookPayload } from '../common/security/webhook-signature';
import {
  parseWebhookUrl,
  resolvePublicAddress,
  safeWebhookPost,
  WebhookPostResult,
} from '../common/security/safe-webhook';
import {
  AlertViewer,
  IncidentSeverity,
  isIncidentSeverity,
  severityRank,
} from './ops-alert.types';

/** A test ping older than this cannot be used to verify a destination. */
export const TEST_PING_VALID_MS = 24 * 60 * 60_000;

type EncParts = { ciphertext: string; iv: string; authTag: string };

export type DestinationView = {
  id: string;
  scope: 'platform' | 'tenant';
  tenantId: string | null;
  type: string;
  label: string;
  /** Host only. The full URL may carry a token and is never returned. */
  urlHost: string;
  minSeverity: string;
  enabled: boolean;
  verified: boolean;
  verifiedAt: Date | null;
  lastTestAt: Date | null;
  lastTestOk: boolean | null;
  lastTestErrorClass: string | null;
  createdAt: Date;
};

const VIEW_SELECT = {
  id: true,
  tenantId: true,
  type: true,
  label: true,
  urlHost: true,
  minSeverity: true,
  enabled: true,
  verified: true,
  verifiedAt: true,
  lastTestAt: true,
  lastTestOk: true,
  lastTestErrorClass: true,
  createdAt: true,
} as const;

/**
 * External alert destinations (signed https webhooks), per tenant or platform-wide.
 * A destination receives alerts only when it is enabled AND verified; verification needs a
 * successful signed test ping that a SUPER_ADMIN then confirms. URLs and signing secrets are
 * stored encrypted and are never returned or logged.
 */
@Injectable()
export class OpsAlertDestinationService {
  private readonly logger = new Logger(OpsAlertDestinationService.name);
  /** Replaceable in tests; production always uses the SSRF-hardened poster. */
  post: typeof safeWebhookPost = safeWebhookPost;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: SecretVaultService,
    private readonly config: ConfigService,
  ) {}

  private assertAdmin(viewer: AlertViewer): void {
    if (viewer.role !== 'SUPER_ADMIN' && viewer.role !== 'ADMIN')
      throw new ForbiddenException('Admin role required');
  }

  /** Tenant filter for the rows a viewer may manage. */
  private scopeWhere(viewer: AlertViewer, requestedTenantId?: string | null) {
    this.assertAdmin(viewer);
    if (viewer.role === 'SUPER_ADMIN')
      return requestedTenantId ? { tenantId: requestedTenantId } : {};
    if (requestedTenantId && requestedTenantId !== viewer.tenantId)
      throw new ForbiddenException('Cross-tenant access denied');
    return { tenantId: viewer.tenantId };
  }

  private view(row: {
    [K in keyof typeof VIEW_SELECT]: unknown;
  }): DestinationView {
    const r = row as Omit<DestinationView, 'scope'>;
    return { ...r, scope: r.tenantId ? 'tenant' : 'platform' };
  }

  async list(viewer: AlertViewer, requestedTenantId?: string | null) {
    const rows = await this.prisma.opsAlertDestination.findMany({
      where: this.scopeWhere(viewer, requestedTenantId),
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: VIEW_SELECT,
    });
    return {
      destinations: rows.map((r) => this.view(r)),
      // The legacy env destination is platform configuration: visible to the platform admin only.
      envWebhook:
        viewer.role === 'SUPER_ADMIN'
          ? {
              configured: Boolean(
                this.config.get<string>('OPS_ALERT_WEBHOOK_URL')?.trim(),
              ),
            }
          : null,
      vaultReady: this.vault.isReady(),
    };
  }

  private async requireRow(viewer: AlertViewer, id: string) {
    const row = await this.prisma.opsAlertDestination.findFirst({
      where: { id, ...this.scopeWhere(viewer) },
    });
    if (!row) throw new NotFoundException('Destination not found');
    return row;
  }

  private async validateUrl(raw: string): Promise<URL> {
    const parsed = parseWebhookUrl(raw);
    if (!parsed.ok)
      throw new BadRequestException(
        parsed.errorClass === 'invalid_url'
          ? 'Destination must be an https URL without credentials or a fragment'
          : 'Destination host is not allowed',
      );
    const resolved = await resolvePublicAddress(parsed.url);
    if (!resolved.ok)
      throw new BadRequestException(
        resolved.errorClass === 'dns_failed'
          ? 'Destination host could not be resolved'
          : 'Destination resolves to a private or reserved address',
      );
    return parsed.url;
  }

  async create(
    viewer: AlertViewer,
    input: {
      label: string;
      url: string;
      minSeverity?: string;
      /** SUPER_ADMIN only: a tenant id, or omitted/null for a platform destination. */
      tenantId?: string | null;
    },
  ) {
    this.assertAdmin(viewer);
    if (!this.vault.isReady())
      throw new ServiceUnavailableException(
        'Secret storage is not configured; destinations cannot be saved',
      );
    const tenantId =
      viewer.role === 'SUPER_ADMIN'
        ? (input.tenantId ?? null)
        : viewer.tenantId;
    if (
      viewer.role !== 'SUPER_ADMIN' &&
      input.tenantId &&
      input.tenantId !== viewer.tenantId
    )
      throw new ForbiddenException('Cross-tenant access denied');
    const minSeverity = input.minSeverity ?? 'WARN';
    if (!isIncidentSeverity(minSeverity))
      throw new BadRequestException('Unknown severity');
    const url = await this.validateUrl(input.url);
    const signingSecret = randomBytes(32).toString('hex');
    const row = await this.prisma.opsAlertDestination.create({
      data: {
        tenantId,
        type: 'WEBHOOK',
        label: input.label.trim().slice(0, 80),
        urlEnc: this.vault.encrypt(url.toString()),
        urlHost: url.hostname,
        signingSecretEnc: this.vault.encrypt(signingSecret),
        minSeverity,
        createdBy: viewer.sub,
      },
      select: VIEW_SELECT,
    });
    await this.audit(viewer, 'ops_alert_destination.create', row.id, tenantId, {
      urlHost: url.hostname,
      minSeverity,
    });
    // Shown once so the receiver can check signatures. It is not retrievable later.
    return { destination: this.view(row), signingSecret };
  }

  async update(
    viewer: AlertViewer,
    id: string,
    patch: {
      label?: string;
      minSeverity?: string;
      enabled?: boolean;
      url?: string;
    },
  ) {
    const row = await this.requireRow(viewer, id);
    const data: Record<string, unknown> = {};
    if (patch.label !== undefined) data.label = patch.label.trim().slice(0, 80);
    if (patch.minSeverity !== undefined) {
      if (!isIncidentSeverity(patch.minSeverity))
        throw new BadRequestException('Unknown severity');
      data.minSeverity = patch.minSeverity;
    }
    if (patch.enabled !== undefined) data.enabled = patch.enabled;
    let urlChanged = false;
    if (patch.url !== undefined) {
      if (!this.vault.isReady())
        throw new ServiceUnavailableException(
          'Secret storage is not configured',
        );
      const url = await this.validateUrl(patch.url);
      data.urlEnc = this.vault.encrypt(url.toString());
      data.urlHost = url.hostname;
      // A new address has not been tested or confirmed by anyone.
      data.verified = false;
      data.verifiedBy = null;
      data.verifiedAt = null;
      data.lastTestAt = null;
      data.lastTestOk = null;
      data.lastTestErrorClass = null;
      urlChanged = true;
    }
    const updated = await this.prisma.opsAlertDestination.update({
      where: { id: row.id },
      data,
      select: VIEW_SELECT,
    });
    await this.audit(viewer, 'ops_alert_destination.update', id, row.tenantId, {
      fields: Object.keys(patch).sort().join(','),
      urlChanged,
    });
    return this.view(updated);
  }

  /** Signed test ping. Records the outcome; does not verify the destination by itself. */
  async sendTest(viewer: AlertViewer, id: string, now: Date = new Date()) {
    const row = await this.requireRow(viewer, id);
    const result = await this.deliverTo(row, {
      source: 'amqur-ops',
      event: 'test',
      summary: 'AMQUR alert destination test. No action is needed.',
      destinationId: row.id,
      at: now.toISOString(),
    });
    await this.prisma.opsAlertDestination.update({
      where: { id: row.id },
      data: {
        lastTestAt: now,
        lastTestOk: result.ok,
        lastTestErrorClass: result.ok ? null : result.errorClass,
      },
    });
    await this.audit(viewer, 'ops_alert_destination.test', id, row.tenantId, {
      ok: result.ok,
      errorClass: result.ok ? null : result.errorClass,
    });
    return {
      ok: result.ok,
      errorClass: result.ok ? null : result.errorClass,
      testedAt: now.toISOString(),
    };
  }

  /** SUPER_ADMIN confirms the test ping arrived. Needs a recent successful ping. */
  async verify(viewer: AlertViewer, id: string, now: Date = new Date()) {
    if (viewer.role !== 'SUPER_ADMIN')
      throw new ForbiddenException(
        'Only a platform admin can verify a destination',
      );
    const row = await this.requireRow(viewer, id);
    if (
      !row.lastTestOk ||
      !row.lastTestAt ||
      now.getTime() - row.lastTestAt.getTime() > TEST_PING_VALID_MS
    )
      throw new BadRequestException(
        'Send a successful test ping first (within the last 24 hours)',
      );
    const updated = await this.prisma.opsAlertDestination.update({
      where: { id: row.id },
      data: { verified: true, verifiedBy: viewer.sub, verifiedAt: now },
      select: VIEW_SELECT,
    });
    await this.audit(viewer, 'ops_alert_destination.verify', id, row.tenantId);
    return this.view(updated);
  }

  /** Destinations that should receive an alert of this scope and severity. */
  async eligibleFor(alert: {
    tenantId: string | null;
    severity: IncidentSeverity | string;
  }): Promise<Array<{ id: string }>> {
    const rows = await this.prisma.opsAlertDestination.findMany({
      where: {
        enabled: true,
        verified: true,
        // Platform destinations hear everything; a tenant's destinations only its own alerts.
        OR: [
          { tenantId: null },
          ...(alert.tenantId ? [{ tenantId: alert.tenantId }] : []),
        ],
      },
      select: { id: true, minSeverity: true },
      take: 50,
    });
    return rows
      .filter(
        (r) => severityRank(alert.severity) >= severityRank(r.minSeverity),
      )
      .map((r) => ({ id: r.id }));
  }

  /** Deliver one payload to one stored destination. Never throws. */
  async deliver(
    destinationId: string,
    payload: Record<string, unknown>,
  ): Promise<WebhookPostResult> {
    const row = await this.prisma.opsAlertDestination.findUnique({
      where: { id: destinationId },
    });
    if (!row || !row.enabled || !row.verified)
      return { ok: false, errorClass: 'blocked_host', retryable: false };
    return this.deliverTo(row, payload);
  }

  private async deliverTo(
    row: { id: string; urlEnc: unknown; signingSecretEnc: unknown },
    payload: Record<string, unknown>,
  ): Promise<WebhookPostResult> {
    let url: string;
    let secret: string;
    try {
      url = this.vault.decrypt(row.urlEnc as EncParts);
      secret = this.vault.decrypt(row.signingSecretEnc as EncParts);
    } catch {
      this.logger.warn(`ops_alert_destination_undecryptable id=${row.id}`);
      return { ok: false, errorClass: 'invalid_url', retryable: false };
    }
    const body = JSON.stringify(payload);
    return this.post(url, body, signWebhookPayload(body, secret, randomUUID()));
  }

  /** Summary for the integration health view: counts only. */
  async health(tenantId: string | null) {
    const rows = await this.prisma.opsAlertDestination.findMany({
      where: tenantId ? { OR: [{ tenantId }, { tenantId: null }] } : {},
      select: { enabled: true, verified: true, lastTestOk: true },
      take: 200,
    });
    return {
      configured: rows.length,
      active: rows.filter((r) => r.enabled && r.verified).length,
      unverified: rows.filter((r) => r.enabled && !r.verified).length,
      envWebhookConfigured: Boolean(
        this.config.get<string>('OPS_ALERT_WEBHOOK_URL')?.trim(),
      ),
    };
  }

  private async audit(
    viewer: AlertViewer,
    action: string,
    resourceId: string,
    tenantId: string | null,
    metadata?: Record<string, unknown>,
  ) {
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId,
          userId: viewer.sub,
          action,
          resource: 'OpsAlertDestination',
          resourceId,
          metadata: metadata as never,
        },
      });
    } catch {
      this.logger.warn(`audit_write_failed action=${action}`);
    }
  }
}
