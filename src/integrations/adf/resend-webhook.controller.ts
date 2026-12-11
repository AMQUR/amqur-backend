import { Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { ResendWebhookService } from './resend-webhook.service';

type RequestWithRawBody = Request & { rawBody?: Buffer };

/**
 * POST /api/webhooks/resend — mail-provider delivery events (Svix-signed).
 *
 * Public by necessity, so everything rests on the signature: the handler reads the RAW request
 * bytes (NestFactory `rawBody: true`, see src/main.ts) and never a re-serialized body. Without
 * the raw bytes it refuses rather than guess. Rate-limited per caller address.
 */
@Controller('webhooks/resend')
export class ResendWebhookController {
  constructor(private readonly webhooks: ResendWebhookService) {}

  @Public()
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  @Post()
  @HttpCode(200)
  async receive(
    @Req() req: RequestWithRawBody,
    @Headers('svix-id') id: string | undefined,
    @Headers('svix-timestamp') timestamp: string | undefined,
    @Headers('svix-signature') signature: string | undefined,
  ) {
    return this.webhooks.receive({
      // The RAW bytes only. Absent (wrong bootstrap, empty body) → refused, never re-serialized.
      rawBody: Buffer.isBuffer(req.rawBody) ? req.rawBody : undefined,
      id,
      timestamp,
      signature,
    });
  }
}
