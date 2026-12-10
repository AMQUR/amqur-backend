import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export type OpsStateValue = Record<string, string | number | boolean | null>;

/**
 * Small cross-process operations state (worker liveness beat, delivery-monitor state, alert
 * cooldowns). Backed by Postgres so the API can read what the worker wrote without Redis.
 * Keys and values hold ids, counts and timestamps only — never customer data.
 */
@Injectable()
export class OpsStateStore {
  constructor(private readonly prisma: PrismaService) {}

  async get(key: string): Promise<{ value: OpsStateValue; at: Date } | null> {
    const row = await this.prisma.opsState.findUnique({ where: { key } });
    if (!row) return null;
    return { value: (row.value ?? {}) as OpsStateValue, at: row.at };
  }

  async set(
    key: string,
    value: OpsStateValue,
    at: Date = new Date(),
  ): Promise<void> {
    await this.prisma.opsState.upsert({
      where: { key },
      create: { key, value, at },
      update: { value, at },
    });
  }

  /**
   * Claim a cooldown slot. Exactly one caller across all processes wins per window:
   *  - no row yet            → create it (a unique-key race loses);
   *  - row inside the window → refused;
   *  - `newestAt` given and nothing is newer than the last claim → refused (nothing new to say);
   *  - otherwise a compare-and-set on the previous timestamp.
   * Returns the previous claim time (null = first claim) on a win, or `false`.
   */
  async claim(
    key: string,
    windowMs: number,
    now: Date = new Date(),
    newestAt?: Date | null,
  ): Promise<{ previousAt: Date | null } | false> {
    const row = await this.prisma.opsState.findUnique({ where: { key } });
    if (!row) {
      try {
        await this.prisma.opsState.create({ data: { key, at: now } });
        return { previousAt: null };
      } catch (e) {
        if (
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002'
        )
          return false;
        throw e;
      }
    }
    if (now.getTime() - row.at.getTime() < windowMs) return false;
    if (newestAt && newestAt.getTime() <= row.at.getTime()) return false;
    const won = await this.prisma.opsState.updateMany({
      where: { key, at: row.at },
      data: { at: now },
    });
    return won.count === 1 ? { previousAt: row.at } : false;
  }

  /** Give a claimed slot back (the alert could not be delivered) so the next tick retries. */
  async release(
    key: string,
    claimedAt: Date,
    previousAt: Date | null,
  ): Promise<void> {
    await this.prisma.opsState.updateMany({
      where: { key, at: claimedAt },
      data: { at: previousAt ?? new Date(0) },
    });
  }
}
