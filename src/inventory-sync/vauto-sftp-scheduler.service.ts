import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { setTimeout as wait } from 'node:timers/promises';
import { VAutoSftpIngestionService } from '../integrations/vauto/vauto-sftp-ingestion.service';
import { OpsAlertService } from '../observability/ops-alert.service';

const DEFAULT_POLL_MS = 30 * 60_000;
const RETRY_DELAYS_MS = [5_000, 10_000, 20_000];

@Injectable()
export class VAutoSftpSchedulerService {
  private readonly logger = new Logger(VAutoSftpSchedulerService.name);
  private running = false;

  constructor(
    private readonly ingestion: VAutoSftpIngestionService,
    private readonly opsAlerts: OpsAlertService,
    private readonly config: ConfigService,
  ) {}

  /** The dedicated worker owns this loop. Stop drains its current bounded import. */
  start(): () => Promise<void> {
    if (this.running || !this.ingestion.isEnabled())
      return async () => undefined;

    const pollMs =
      this.config.get<number>('AMQUR_VAUTO_SFTP_POLL_MS') ?? DEFAULT_POLL_MS;
    const controller = new AbortController();
    this.running = true;
    this.logger.log(`vAuto SFTP scheduler started; poll interval ${pollMs}ms`);
    const done = this.run(pollMs, controller.signal).finally(() => {
      this.running = false;
    });
    return async () => {
      controller.abort();
      await done;
    };
  }

  private async run(pollMs: number, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        await this.poll(signal);
      } catch {
        this.logger.error('vAuto SFTP scheduled poll failed');
        await this.opsAlerts.notify({
          code: 'inventory.sftp.scheduler_failed',
          severity: 'critical',
          summary: 'The vAuto SFTP worker could not finish its scheduled poll.',
        });
      }
      await this.delay(pollMs, signal);
    }
  }

  private async poll(signal: AbortSignal) {
    let onlyKeys: string[] | undefined;
    for (
      let attempt = 0;
      attempt <= RETRY_DELAYS_MS.length && !signal.aborted;
      attempt++
    ) {
      const results = await this.ingestion.runAllSources({ onlyKeys });
      for (const result of results) {
        this.logger.log(
          `vAuto source=${result.feedSourceKey} status=${result.status} run=${result.runId ?? '-'}`,
        );
      }
      const retryableFailures = results.filter(
        (result) => result.status === 'FAILED' && result.retryable === true,
      );
      onlyKeys = retryableFailures.map((result) => result.feedSourceKey);
      const retryDelayMs = RETRY_DELAYS_MS[attempt];
      if (!onlyKeys.length) return;
      if (retryDelayMs === undefined) {
        if (signal.aborted) return;
        await Promise.all(
          retryableFailures.map((result) =>
            this.opsAlerts.notify({
              code: 'inventory.sftp.retry_exhausted',
              severity: 'critical',
              summary:
                'The vAuto worker exhausted retries while checking a feed.',
              context: {
                feedSourceKey: result.feedSourceKey,
                errorClass: result.detail ?? 'transient_failure',
              },
            }),
          ),
        );
        return;
      }
      await this.delay(retryDelayMs, signal);
    }
  }

  private async delay(ms: number, signal: AbortSignal) {
    try {
      await wait(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
