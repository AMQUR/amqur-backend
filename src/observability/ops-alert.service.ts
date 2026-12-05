import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { MetricsService } from './metrics.service';
import { VAutoAlertCooldown } from './vauto-alert-cooldown';

export type OpsAlertSeverity = 'info' | 'warning' | 'critical';

export type OpsAlertPayload = {
  code: string;
  severity: OpsAlertSeverity;
  summary: string;
  /** Non-secret structured context only. */
  context?: Record<string, string | number | boolean | null>;
};

/**
 * Fail-closed outbound ops alerts.
 * Delivers only when OPS_ALERT_WEBHOOK_URL is configured. Never logs secrets.
 */
@Injectable()
export class OpsAlertService {
  private readonly logger = new Logger(OpsAlertService.name);
  private readonly vautoCooldown = new VAutoAlertCooldown();

  constructor(
    private readonly config: ConfigService,
    private readonly metrics: MetricsService,
  ) {}

  webhookConfigured(): boolean {
    return this.webhookEndpoint() !== null;
  }

  async notify(
    alert: OpsAlertPayload,
  ): Promise<{ delivered: boolean; reason?: string }> {
    const configured = this.config.get<string>('OPS_ALERT_WEBHOOK_URL')?.trim();
    if (!configured) {
      this.metrics.increment('ops.alert.skipped_unconfigured');
      return { delivered: false, reason: 'OPS_ALERT_WEBHOOK_URL_unset' };
    }
    const url = this.webhookEndpoint();
    if (!url) {
      this.metrics.increment('ops.alert.skipped_invalid_endpoint');
      return { delivered: false, reason: 'OPS_ALERT_WEBHOOK_URL_invalid' };
    }
    let release: ((delivered: boolean) => Promise<void>) | null = null;
    const code = alert.code.slice(0, 80);
    const deploymentTier =
      this.config.get<string>('DEPLOYMENT_TIER') ?? 'unknown';
    if (code.startsWith('inventory.sftp.')) {
      const incident = JSON.stringify([
        deploymentTier,
        code,
        alert.context?.feedSourceKey ?? null,
        alert.context?.errorClass ?? null,
      ]);
      release = await this.vautoCooldown.claim(
        incident,
        this.config.get<string>('REDIS_URL'),
      );
      if (!release) {
        this.metrics.increment('ops.alert.suppressed_repeat');
        return { delivered: false, reason: 'duplicate_suppressed' };
      }
    }
    let delivered = false;
    try {
      const body = {
        source: 'amqur-ops',
        code,
        severity: alert.severity,
        summary: alert.summary.slice(0, 400),
        context: alert.context ?? {},
        at: new Date().toISOString(),
        deploymentTier,
      };
      await axios.post(url, body, {
        timeout: 8_000,
        maxRedirects: 0,
        validateStatus: (s) => s >= 200 && s < 300,
      });
      delivered = true;
      this.metrics.increment('ops.alert.delivered');
      this.logger.log(`ops_alert_delivered code=${code}`);
      return { delivered: true };
    } catch {
      this.metrics.increment('ops.alert.failed');
      this.logger.warn(`ops_alert_failed code=${code}`);
      return { delivered: false, reason: 'delivery_failed' };
    } finally {
      await release?.(delivered);
    }
  }

  private webhookEndpoint(): string | null {
    const raw = this.config.get<string>('OPS_ALERT_WEBHOOK_URL')?.trim();
    if (!raw) return null;
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.hash
        ? raw
        : null;
    } catch {
      return null;
    }
  }
}
