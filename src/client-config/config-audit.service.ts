import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { ConfigActor, ConfigChange } from './client-config.types';
import { redactValue } from './redaction';

export type ConfigAuditInput = {
  tenantId?: string | null;
  dealerGroupId?: string | null;
  actor: ConfigActor | null;
  entity: string;
  entityId?: string | null;
  action: string;
  /** Already-diffed changes; redacted again here so no caller can leak by mistake. */
  changes: ConfigChange[];
  reason?: string | null;
};

type Db = Pick<PrismaService, 'configAudit'>;

/** Field-level history of configuration writes. Never stores a secret or personal data. */
@Injectable()
export class ConfigAuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(input: ConfigAuditInput, db: Db = this.prisma) {
    const changes = input.changes.map((c) => ({
      field: c.field,
      before: redactValue(c.field, c.before),
      after: redactValue(c.field, c.after),
    }));
    return db.configAudit.create({
      data: {
        tenantId: input.tenantId ?? null,
        dealerGroupId: input.dealerGroupId ?? null,
        actorUserId: input.actor?.sub ?? null,
        actorRole: input.actor?.role ?? null,
        entity: input.entity,
        entityId: input.entityId ?? null,
        action: input.action,
        changes: changes as unknown as Prisma.InputJsonValue,
        reason: input.reason
          ? String(redactValue('reason', input.reason)).slice(0, 300)
          : null,
      },
      select: { id: true },
    });
  }

  /** Tenant-scoped history. `tenantId` is always applied; there is no unscoped read here. */
  async listForTenant(
    tenantId: string,
    q: { entity?: string; entityId?: string; limit?: number; before?: string },
  ) {
    const take = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const before = q.before ? new Date(q.before) : null;
    return this.prisma.configAudit.findMany({
      where: {
        tenantId,
        ...(q.entity ? { entity: q.entity } : {}),
        ...(q.entityId ? { entityId: q.entityId } : {}),
        ...(before && !Number.isNaN(before.getTime())
          ? { createdAt: { lt: before } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  /** Client-level history (rows with no tenant, e.g. client create/rename). SUPER_ADMIN only. */
  async listForClient(dealerGroupId: string, limit = 50) {
    return this.prisma.configAudit.findMany({
      where: { dealerGroupId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
  }
}
