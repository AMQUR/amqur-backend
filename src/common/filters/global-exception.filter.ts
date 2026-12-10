import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { captureError } from '../../observability/instrument';
import { loggablePath } from '../middleware/logger.middleware';
import { redactForLog } from '../security/sensitive-data';

const SAFE_TOKEN = /^[\w.:-]{1,80}$/;

/** First non-empty line of an error message with every value-like part removed. */
function safeFirstLine(message: unknown): string {
  if (typeof message !== 'string') return '';
  const first =
    message
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? '';
  return redactForLog(first.slice(0, 500))
    .replace(/"[^"]*"|'[^']*'|<[^>]*>/g, '[value]')
    .replace(/\d{4,}/g, '[n]')
    .slice(0, 200);
}

/**
 * One log line for an unexpected error: what kind, where, which request. Never the exception
 * object itself: Prisma errors embed the query arguments (customer data) in message and meta.
 * The full error still goes to error monitoring, which applies its own scrubbing.
 */
function describeUnhandled(
  exception: unknown,
  request: Request | undefined,
): string {
  const e =
    exception && typeof exception === 'object'
      ? (exception as { name?: unknown; code?: unknown; message?: unknown })
      : {};
  const token = (v: unknown, fallback: string) =>
    (typeof v === 'string' || typeof v === 'number') &&
    SAFE_TOKEN.test(String(v))
      ? String(v)
      : fallback;
  const req = (request ?? {}) as {
    method?: string;
    originalUrl?: string;
    url?: string;
    route?: { path?: unknown };
    requestId?: unknown;
  };
  // The matched route pattern (`/users/:id`) when there is one, else the redacted path.
  const route =
    typeof req.route?.path === 'string'
      ? req.route.path
      : loggablePath(req.originalUrl ?? req.url ?? '');
  return [
    'UNHANDLED ERROR',
    `name=${token(e.name, exception instanceof Error ? 'Error' : typeof exception)}`,
    `code=${token(e.code, '-')}`,
    `route=${token(req.method, '-')} ${route}`,
    `requestId=${token(req.requestId, '-')}`,
    `message=${JSON.stringify(safeFirstLine(e.message))}`,
  ].join(' | ');
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();

      if (typeof res === 'string') {
        message = res;
      } else if (typeof res === 'object') {
        const r: any = res;
        message = r.message ?? message;
      }
    }

    if (!(exception instanceof HttpException)) {
      console.error(describeUnhandled(exception, request));
      captureError(exception, { source: 'global-exception-filter' });
    } else if (status >= 500) {
      captureError(exception, { source: 'http-5xx' });
    }

    response.status(status).json({
      success: false,
      statusCode: status,
      message,
      path: request.url,
      timestamp: new Date().toISOString(),
    });
  }
}
