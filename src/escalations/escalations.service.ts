import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  EscalationNotificationStatus,
  EscalationStatus,
  EscalationUrgency,
  Prisma,
} from '@prisma/client';
import axios from 'axios';
import { OutboxService } from '../integrations/core/outbox.service';
import {
  syntheticStamp,
  turnIsSynthetic,
} from '../test-traffic/traffic-context';
import {
  computeSlaDueAt,
  deriveDepartment,
  derivePriority,
  hoursForDepartment,
  reasonCategory,
} from './escalation-rules';

@Injectable()
export class EscalationsService {
  private readonly logger = new Logger(EscalationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  list(tenantId: string, locationId?: string) {
    return this.prisma.escalation.findMany({
      where: {
        tenantId,
        ...(locationId ? { locationId } : {}),
        status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
        // Test-traffic handoffs are not work for staff.
        isSynthetic: false,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        tenantId: true,
        locationId: true,
        conversationId: true,
        reason: true,
        urgency: true,
        status: true,
        summary: true,
        metadata: true,
        notifiedAt: true,
        department: true,
        priority: true,
        reasonCategory: true,
        assignedUserId: true,
        notificationStatus: true,
        notificationReason: true,
        slaDueAt: true,
        needsManagerReview: true,
        acknowledgedAt: true,
        resolvedAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async create(params: {
    tenantId: string;
    locationId?: string | null;
    externalKey: string;
    reason: string;
    urgency?: EscalationUrgency;
    summary?: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    const conv = await this.prisma.conversation.findUnique({
      where: {
        tenantId_externalKey: {
          tenantId: params.tenantId,
          externalKey: params.externalKey,
        },
      },
      select: { id: true, state: true, isSynthetic: true, testRunId: true },
    });
    // Test traffic (docs/TEST_TRAFFIC.md): the escalation is recorded, marked synthetic, and
    // NEVER notifies staff — no webhook call and no notification job.
    const synthetic = conv?.isSynthetic === true || turnIsSynthetic();
    const stamp = synthetic
      ? {
          isSynthetic: true,
          testRunId: conv?.testRunId ?? syntheticStamp().testRunId ?? null,
        }
      : {};
    const queue = await this.queueColumns(params, conv?.state);
    if (synthetic) {
      queue.notificationStatus = EscalationNotificationStatus.SUPPRESSED;
      queue.notificationReason = 'synthetic_conversation';
    }

    // Duplicate prevention: one open logical handoff per conversation.
    const openHandoff = conv?.id
      ? await this.prisma.$transaction(async (tx) => {
          const existing = await tx.escalation.findFirst({
            where: {
              tenantId: params.tenantId,
              conversationId: conv.id,
              status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
            },
            orderBy: { createdAt: 'desc' },
          });
          if (existing) {
            return { escalation: existing, deduped: true as const };
          }
          const created = await tx.escalation.create({
            data: {
              tenantId: params.tenantId,
              locationId: params.locationId ?? null,
              conversationId: conv.id,
              reason: params.reason,
              urgency: params.urgency ?? EscalationUrgency.NORMAL,
              summary: params.summary,
              metadata: params.metadata,
              ...stamp,
              ...queue,
            },
          });
          await this.writeCreatedEvent(tx, params.tenantId, created.id, queue);
          return { escalation: created, deduped: false as const };
        })
      : null;

    if (openHandoff?.deduped) {
      return {
        escalation: openHandoff.escalation,
        notified: Boolean(openHandoff.escalation.notifiedAt),
        queued: false,
        deduped: true,
      };
    }

    const escalation =
      openHandoff?.escalation ??
      (await this.prisma.escalation.create({
        data: {
          tenantId: params.tenantId,
          locationId: params.locationId ?? null,
          conversationId: conv?.id ?? null,
          reason: params.reason,
          urgency: params.urgency ?? EscalationUrgency.NORMAL,
          summary: params.summary,
          metadata: params.metadata,
          ...stamp,
          ...queue,
        },
      }));
    if (!openHandoff) {
      await this.writeCreatedEvent(
        this.prisma,
        params.tenantId,
        escalation.id,
        queue,
      );
    }

    let notified = false;
    let queued = false;
    const webhook = process.env.CRM_WEBHOOK_URL?.trim();
    const notifyPayload = {
      event: 'HUMAN_HANDOFF',
      tenantId: params.tenantId,
      locationId: params.locationId,
      conversationId: params.externalKey,
      escalationId: escalation.id,
      reason: params.reason,
      urgency: escalation.urgency,
      summary: params.summary,
      timestamp: new Date().toISOString(),
    };

    if (synthetic) {
      // Deliberately nothing: test traffic never reaches a person.
    } else if (webhook) {
      try {
        await axios.post(webhook, notifyPayload, { timeout: 8_000 });
        notified = true;
        await this.prisma.escalation.update({
          where: { id: escalation.id },
          data: {
            notifiedAt: new Date(),
            notificationStatus: EscalationNotificationStatus.SENT,
            notificationReason: 'legacy_crm_webhook_accepted',
            notificationUpdatedAt: new Date(),
          },
        });
      } catch (err: unknown) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: string }).code)
            : 'ERR';
        const status =
          err && typeof err === 'object' && 'response' in err
            ? String(
                (err as { response?: { status?: number } }).response?.status ??
                  '',
              )
            : '';
        this.logger.warn(
          `Escalation CRM notify failed code=${code} http=${status || 'n/a'} — enqueueing outbox`,
        );
        try {
          await this.outbox.enqueue({
            tenantId: params.tenantId,
            topic: 'escalation.notify',
            idempotencyKey: `escalation-notify:${escalation.id}`,
            payload: notifyPayload,
          });
          queued = true;
          await this.prisma.escalation.update({
            where: { id: escalation.id },
            data: {
              notificationStatus: EscalationNotificationStatus.QUEUED,
              notificationReason: 'legacy_crm_webhook_queued',
              notificationUpdatedAt: new Date(),
            },
          });
        } catch (enqueueErr: unknown) {
          this.logger.error(
            `Escalation outbox enqueue failed: ${enqueueErr instanceof Error ? enqueueErr.message : 'unknown'}`,
          );
        }
      }
    } else {
      // No webhook configured — durable record only; do not claim notification.
      this.logger.warn(
        'CRM_WEBHOOK_URL unset — escalation persisted without outbound notify',
      );
    }

    await this.auditSafe({
      tenantId: params.tenantId,
      action: 'escalation.create',
      resourceId: escalation.id,
      metadata: {
        locationId: params.locationId ?? null,
        reason: params.reason,
        notified,
        queued,
        ...(synthetic ? { synthetic: true } : {}),
      },
    });

    return { escalation, notified, queued, deduped: false };
  }

  /**
   * Add a customer-reported detail to the open escalation, or create one.
   * Does not open a second handoff and does not send another notification.
   * `notified` is true only when a previous delivery actually succeeded.
   */
  async appendCustomerReport(params: {
    tenantId: string;
    locationId?: string | null;
    externalKey: string;
    reason: string;
    urgency: EscalationUrgency;
    line: string;
    metadata?: Prisma.InputJsonValue;
  }) {
    const channelConfigured = Boolean(process.env.CRM_WEBHOOK_URL?.trim());
    const conv = await this.prisma.conversation.findUnique({
      where: {
        tenantId_externalKey: {
          tenantId: params.tenantId,
          externalKey: params.externalKey,
        },
      },
      select: { id: true },
    });
    const existing = conv?.id
      ? await this.prisma.escalation.findFirst({
          where: {
            tenantId: params.tenantId,
            conversationId: conv.id,
            status: { in: ['OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'] },
          },
          orderBy: { createdAt: 'desc' },
        })
      : null;

    if (!existing) {
      const created = await this.create({
        tenantId: params.tenantId,
        locationId: params.locationId,
        externalKey: params.externalKey,
        reason: params.reason,
        urgency: params.urgency,
        summary: params.line,
        metadata: params.metadata,
      });
      return { ...created, channelConfigured };
    }

    const rank: Record<string, number> = {
      LOW: 0,
      NORMAL: 1,
      HIGH: 2,
      CRITICAL: 3,
    };
    const urgency =
      (rank[params.urgency] ?? 0) > (rank[existing.urgency] ?? 0)
        ? params.urgency
        : existing.urgency;
    const prior = existing.summary ?? '';
    const summary = prior.includes(params.line)
      ? prior
      : `${prior}${prior ? ' || ' : ''}${params.line}`.slice(0, 4000);
    const timeline = Array.isArray(
      (existing.metadata as { timeline?: unknown } | null)?.timeline,
    )
      ? [...((existing.metadata as { timeline: unknown[] }).timeline ?? [])]
      : [];
    timeline.push({
      at: new Date().toISOString(),
      text: params.line.slice(0, 500),
    });
    const updated = await this.prisma.escalation.update({
      where: { id: existing.id },
      data: {
        summary,
        urgency,
        reason:
          (rank[params.urgency] ?? 0) > (rank[existing.urgency] ?? 0)
            ? params.reason
            : existing.reason,
        metadata: this.mergeMeta(existing.metadata, {
          ...(params.metadata &&
          typeof params.metadata === 'object' &&
          !Array.isArray(params.metadata)
            ? (params.metadata as Record<string, unknown>)
            : {}),
          timeline: timeline.slice(-20),
        }),
      },
    });
    await this.auditSafe({
      tenantId: params.tenantId,
      action: 'escalation.append',
      resourceId: existing.id,
      metadata: {
        notified: Boolean(existing.notifiedAt),
        channelConfigured,
        urgency,
      },
    });
    return {
      escalation: updated,
      notified: Boolean(existing.notifiedAt),
      queued: false,
      deduped: true,
      channelConfigured,
    };
  }

  async acknowledge(params: {
    tenantId: string;
    escalationId: string;
    actorUserId: string;
    locationId?: string | null;
  }) {
    const esc = await this.requireScoped(params);
    if (esc.status === 'RESOLVED' || esc.status === 'DISMISSED') {
      throw new ForbiddenException('Escalation already closed');
    }
    const updated = await this.prisma.escalation.update({
      where: { id: esc.id },
      data: {
        status: EscalationStatus.ACKNOWLEDGED,
        acknowledgedById: params.actorUserId,
        acknowledgedAt: new Date(),
        metadata: this.mergeMeta(esc.metadata, {
          acknowledgedBy: params.actorUserId,
          acknowledgedAt: new Date().toISOString(),
        }),
      },
    });
    await this.auditSafe({
      tenantId: params.tenantId,
      userId: params.actorUserId,
      action: 'escalation.acknowledge',
      resourceId: esc.id,
    });
    return updated;
  }

  async claim(params: {
    tenantId: string;
    escalationId: string;
    actorUserId: string;
    locationId?: string | null;
  }) {
    const esc = await this.requireScoped(params);
    if (esc.status === 'RESOLVED' || esc.status === 'DISMISSED') {
      throw new ForbiddenException('Escalation already closed');
    }
    const updated = await this.prisma.escalation.update({
      where: { id: esc.id },
      data: {
        status: EscalationStatus.IN_PROGRESS,
        assignedUserId: params.actorUserId,
        metadata: this.mergeMeta(esc.metadata, {
          claimedBy: params.actorUserId,
          claimedAt: new Date().toISOString(),
        }),
      },
    });
    await this.auditSafe({
      tenantId: params.tenantId,
      userId: params.actorUserId,
      action: 'escalation.claim',
      resourceId: esc.id,
    });
    return updated;
  }

  async resolve(params: {
    tenantId: string;
    escalationId: string;
    actorUserId: string;
    note?: string;
    locationId?: string | null;
  }) {
    const esc = await this.requireScoped(params);
    const updated = await this.prisma.escalation.update({
      where: { id: esc.id },
      data: {
        status: EscalationStatus.RESOLVED,
        resolvedAt: new Date(),
        resolvedById: params.actorUserId,
        resolutionNote: params.note?.slice(0, 500) ?? null,
        metadata: this.mergeMeta(esc.metadata, {
          resolvedBy: params.actorUserId,
          resolveNote: params.note?.slice(0, 500) ?? null,
        }),
      },
    });
    await this.auditSafe({
      tenantId: params.tenantId,
      userId: params.actorUserId,
      action: 'escalation.resolve',
      resourceId: esc.id,
    });
    return updated;
  }

  async addNote(params: {
    tenantId: string;
    escalationId: string;
    actorUserId: string;
    note: string;
    locationId?: string | null;
  }) {
    const esc = await this.requireScoped(params);
    const notes = Array.isArray(
      (esc.metadata as { notes?: unknown } | null)?.notes,
    )
      ? ([...(esc.metadata as { notes: unknown[] }).notes] as unknown[])
      : [];
    notes.push({
      by: params.actorUserId,
      at: new Date().toISOString(),
      text: params.note.slice(0, 500),
    });
    const updated = await this.prisma.escalation.update({
      where: { id: esc.id },
      data: {
        metadata: this.mergeMeta(esc.metadata, { notes }),
      },
    });
    await this.auditSafe({
      tenantId: params.tenantId,
      userId: params.actorUserId,
      action: 'escalation.note',
      resourceId: esc.id,
    });
    return updated;
  }

  private async writeCreatedEvent(
    db: {
      escalationEvent?: {
        create: (args: {
          data: {
            tenantId: string;
            escalationId: string;
            type: string;
            detail: Prisma.InputJsonValue;
          };
        }) => Promise<unknown>;
      };
    },
    tenantId: string,
    escalationId: string,
    queue: {
      department: string;
      priority: string;
      reasonCategory: string;
    },
  ) {
    if (!db.escalationEvent?.create) return;
    await db.escalationEvent.create({
      data: {
        tenantId,
        escalationId,
        type: 'CREATED',
        detail: {
          department: queue.department,
          priority: queue.priority,
          reasonCategory: queue.reasonCategory,
        },
      },
    });
  }

  private async queueColumns(
    params: {
      tenantId: string;
      locationId?: string | null;
      reason: string;
      urgency?: EscalationUrgency;
      summary?: string;
      metadata?: Prisma.InputJsonValue;
    },
    conversationState: unknown,
  ): Promise<{
    department: ReturnType<typeof deriveDepartment>;
    priority: ReturnType<typeof derivePriority>;
    reasonCategory: string;
    slaDueAt: Date;
    notificationStatus: EscalationNotificationStatus;
    notificationReason: string;
  }> {
    const findLocation = this.prisma.location?.findFirst?.bind(
      this.prisma.location,
    );
    const location =
      params.locationId && findLocation
        ? await findLocation({
            where: { id: params.locationId, tenantId: params.tenantId },
            select: {
              departmentHours: true,
              storeHours: true,
              timezone: true,
            },
          })
        : null;
    const department = deriveDepartment({
      metadata: params.metadata,
      conversationState,
    });
    const priority = derivePriority({
      urgency: params.urgency,
      reason: params.reason,
      summary: params.summary,
    });
    const sla = computeSlaDueAt({
      from: new Date(),
      priority,
      hours: hoursForDepartment(location, department),
      timeZone: location?.timezone,
    });
    return {
      department,
      priority,
      reasonCategory: reasonCategory(params.reason),
      slaDueAt: sla.dueAt,
      notificationStatus: EscalationNotificationStatus.NOT_SENT,
      notificationReason: 'in_app_only_no_verified_recipient',
    };
  }

  private async requireScoped(params: {
    tenantId: string;
    escalationId: string;
    locationId?: string | null;
  }) {
    const esc = await this.prisma.escalation.findFirst({
      where: {
        id: params.escalationId,
        tenantId: params.tenantId,
        ...(params.locationId ? { locationId: params.locationId } : {}),
      },
    });
    if (!esc) throw new NotFoundException('Escalation not found');
    return esc;
  }

  private mergeMeta(
    current: Prisma.JsonValue | null,
    patch: Record<string, unknown>,
  ): Prisma.InputJsonValue {
    const base =
      current && typeof current === 'object' && !Array.isArray(current)
        ? { ...(current as Record<string, unknown>) }
        : {};
    return { ...base, ...patch } as Prisma.InputJsonValue;
  }

  private async auditSafe(data: {
    tenantId: string;
    userId?: string;
    action: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }) {
    try {
      await this.prisma.auditLog.create({
        data: {
          tenantId: data.tenantId,
          userId: data.userId,
          action: data.action,
          resource: 'Escalation',
          resourceId: data.resourceId,
          metadata: data.metadata as never,
        },
      });
    } catch {
      // Audit must not block handoff ops.
    }
  }
}
