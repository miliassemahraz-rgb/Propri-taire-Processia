import type { Logger } from '@processia/config/logger';
import type { NextFunction, Request, Response } from 'express';

interface AuthedRequest extends Request {
  auth?: { userId: string };
}

/**
 * Journal d'accès HTTP : une ligne par requête, à la fin de la réponse. Il ne contient que la
 * méthode, le **gabarit** de la route (`/missions/:missionId/comments`, jamais l'URL réelle avec sa
 * chaîne de requête), le statut, la durée, l'identifiant du compte et celui de la mission. Ni corps,
 * ni en-têtes, ni cookies (ADR 0032).
 */
export function httpLogger(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const route = (req.route as { path?: unknown } | undefined)?.path;
      const missionId = (req.params as Record<string, string | undefined> | undefined)?.[
        'missionId'
      ];
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
      logger[level](
        {
          event: 'http',
          method: req.method,
          route: typeof route === 'string' ? route : '(sans route)',
          status: res.statusCode,
          durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
          userId: (req as AuthedRequest).auth?.userId,
          missionId,
        },
        'requête',
      );
    });
    next();
  };
}
