import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { mfaRequiredRoles } from '../auth.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';

/**
 * The only handlers a password-only session of an MFA-required role may reach: enrolment and
 * sign-out on AuthController.
 */
const MFA_ENROLMENT_HANDLERS: ReadonlySet<string> = new Set([
  'setupMfa',
  'confirmMfa',
  'logout',
  'logoutAll',
]);

function isMfaEnrolmentHandler(
  controller: { name?: string } | undefined,
  handler: { name?: string } | undefined,
): boolean {
  return (
    controller?.name === 'AuthController' &&
    !!handler?.name &&
    MFA_ENROLMENT_HANDLERS.has(handler.name)
  );
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const controller = context.getClass();

    const isPublic =
      this.reflector.get<boolean>(IS_PUBLIC_KEY, handler) ??
      this.reflector.get<boolean>(IS_PUBLIC_KEY, controller);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;

    if (!authHeader) {
      throw new UnauthorizedException('Missing token');
    }

    const [type, token] = authHeader.split(' ');

    if (type !== 'Bearer' || !token) {
      throw new UnauthorizedException('Invalid token');
    }

    try {
      // Widget tokens may be signed with a dedicated rotatable secret.
      // The unverified typ claim only selects which secret to check —
      // the signature must still verify against that secret, so a forged
      // typ cannot bypass verification.
      const widgetSecret = this.config
        .get<string>('WIDGET_TOKEN_SECRET')
        ?.trim();
      const decoded = this.jwtService.decode<{ typ?: string } | null>(token);
      const useWidgetSecret = Boolean(
        widgetSecret && decoded && decoded.typ === 'widget',
      );

      const payload = useWidgetSecret
        ? await this.jwtService.verifyAsync(token, { secret: widgetSecret })
        : await this.jwtService.verifyAsync(token);
      // Only access/widget tokens authenticate API calls (MFA challenge tokens never do).
      if (payload?.typ !== 'access' && payload?.typ !== 'widget') {
        throw new UnauthorizedException('Invalid token type');
      }
      // Widget tokens carry the page origin they were minted for. A browser
      // always sends Origin on these cross-site calls, so a token lifted from
      // one site cannot be replayed from a page on another. Tokens issued
      // before this claim existed (≤ token TTL) have no origin and still pass.
      if (payload.typ === 'widget' && typeof payload.origin === 'string') {
        const header = request.headers.origin;
        const presented =
          typeof header === 'string' ? header.trim().toLowerCase() : '';
        if (presented && presented !== payload.origin) {
          throw new UnauthorizedException('Token origin mismatch');
        }
      }
      request.user = payload;
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
    // Staff roles that require MFA may only reach MFA enrollment + logout until verified.
    const user = request.user as {
      typ?: string;
      role?: string;
      amr?: string[];
    };
    if (
      user.typ === 'access' &&
      mfaRequiredRoles().includes(user.role ?? '') &&
      !(user.amr ?? []).includes('otp')
    ) {
      // Decided from the handler Nest matched, never from the URL text: the query string is
      // caller-controlled and Express matches paths loosely, so a string test can be dodged.
      if (!isMfaEnrolmentHandler(controller, handler)) {
        throw new ForbiddenException('mfa_enrollment_required');
      }
    }
    return true;
  }
}
