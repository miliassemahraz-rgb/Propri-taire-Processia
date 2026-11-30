import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { forbidden, unauthorized } from '../common/errors.js';
import { RolesService } from '../auth/roles.service.js';
import { SessionsService } from '../auth/sessions.service.js';
import { safeEqual } from '../auth/crypto.js';
import { SESSION_COOKIE, type AuthedRequest } from '../auth/auth-context.js';
import { POLICY_KEY, type RoutePolicy } from './decorators.js';
import { allows } from './permissions.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Extrait un cookie sans dépendance supplémentaire. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return undefined;
}

/**
 * Garde globale : applique la politique déclarée sur chaque route (`@Can`, `@Public`,
 * `@SessionOnly`, `@Authenticated`). Une route sans politique est refusée (échec fermé) ;
 * `policy/routes.test.ts` échoue avant d'en arriver là.
 */
@Injectable()
export class PolicyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(RolesService) private readonly roles: RolesService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = this.reflector.get<RoutePolicy | undefined>(POLICY_KEY, context.getHandler());
    if (policy === undefined) throw forbidden('NO_POLICY');
    if (policy.kind === 'public') return true;

    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const token = readCookie(request.headers.cookie, SESSION_COOKIE);
    if (token === undefined) throw unauthorized();
    const session = await this.sessions.resolve(token);
    if (session === null) throw unauthorized();

    if (!SAFE_METHODS.has(request.method)) {
      const sent = request.headers['x-csrf-token'];
      if (typeof sent !== 'string' || !safeEqual(sent, session.csrfToken)) {
        throw forbidden('CSRF_INVALID');
      }
    }

    if (policy.kind === 'session_only') {
      const partialRoles =
        session.stage === 'full' ? await this.roles.effectiveRoles(session.userId) : [];
      request.auth = { ...session, roles: partialRoles };
      return true;
    }
    if (session.stage !== 'full') throw forbidden('MFA_REQUIRED');

    const roles = await this.roles.effectiveRoles(session.userId);
    request.auth = { ...session, roles };
    if (policy.kind === 'authenticated') return true;
    if (!allows(roles, policy.action)) throw forbidden();
    return true;
  }
}
