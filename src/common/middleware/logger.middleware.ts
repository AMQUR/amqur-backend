import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

const JWT_LIKE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
/** 20+ chars of the base64url/hex alphabet (UUIDs included). */
const OPAQUE = /^[A-Za-z0-9_-]{20,}$/;

function looksLikeToken(segment: string): boolean {
  if (JWT_LIKE.test(segment)) return true;
  // Route words are lower-case letters and hyphens; random tokens carry digits or capitals.
  return OPAQUE.test(segment) && /[0-9A-Z]/.test(segment);
}

/**
 * The part of a request URL that is safe to log: the path only. Query strings carry customer
 * phone/e-mail, signed-URL signatures and webhook verify tokens, so they are dropped whole;
 * path segments that look like tokens (action-page links, upload ids, JWTs) are masked.
 */
export function loggablePath(url: string): string {
  if (typeof url !== 'string') return '';
  const path = url.split(/[?#]/, 1)[0];
  return path
    .split('/')
    .map((segment) => (looksLikeToken(segment) ? ':redacted' : segment))
    .join('/');
}

@Injectable()
export class LoggerMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const start = Date.now();

    res.on('finish', () => {
      const duration = Date.now() - start;

      const tenantId = (req as any).user?.tenantId ?? 'public';

      console.log(
        `${req.method} ${loggablePath(req.originalUrl)} | tenant=${tenantId} | ${res.statusCode} | ${duration}ms`,
      );
    });

    next();
  }
}
