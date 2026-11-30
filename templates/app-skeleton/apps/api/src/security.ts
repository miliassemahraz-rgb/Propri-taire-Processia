import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { tooMany } from './common/errors.js';

/** Limiteur de débit en mémoire, par adresse (suffit pour une instance ; à partager au-delà). */
export function createRateLimiter(
  limit: number,
  windowMs = 60_000,
  now: () => number = Date.now,
): (
  request: Pick<Request, 'ip'>,
  response: Pick<Response, 'setHeader'>,
  next: NextFunction,
) => void {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (request, _response, next) => {
    const key = request.ip ?? 'unknown';
    const current = now();
    const entry = hits.get(key);
    if (entry === undefined || entry.resetAt <= current) {
      hits.set(key, { count: 1, resetAt: current + windowMs });
      if (hits.size > 10_000) hits.clear();
      next();
      return;
    }
    entry.count += 1;
    if (entry.count > limit) {
      next(tooMany());
      return;
    }
    next();
  };
}

/**
 * Erreurs : les `HttpException` gardent leur corps ; toute autre erreur devient un 500 générique
 * et n'est journalisée que par son nom (les erreurs de base de données citent leurs paramètres).
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      response
        .status(exception.getStatus())
        .json(typeof body === 'string' ? { code: 'ERROR' } : body);
      return;
    }
    const name = exception instanceof Error ? exception.name : 'UnknownError';
    const code =
      exception instanceof Error && 'code' in exception
        ? String((exception as { code: unknown }).code)
        : '-';
    this.logger.error(`Erreur interne : ${name} (${code})`);
    response.status(500).json({ code: 'INTERNAL_ERROR' });
  }
}

/** En-têtes de sécurité, limite de débit de `/auth`, filtre d'erreurs. */
export function configureApp(app: INestApplication, authLimitPerMinute: number): void {
  const express = app as NestExpressApplication;
  express.disable('x-powered-by');
  // Derrière le web (réécriture `/api`), l'adresse du client vient de X-Forwarded-For.
  express.set('trust proxy', 1);
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use('/auth', createRateLimiter(authLimitPerMinute));
  app.useGlobalFilters(new AllExceptionsFilter());
}
