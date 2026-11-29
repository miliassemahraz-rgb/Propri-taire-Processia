import type { INestApplication } from '@nestjs/common';
import type { Logger } from '@processia/config/logger';
import helmet from 'helmet';
import { httpLogger } from './logging/http-logger.js';

/**
 * En-têtes de sécurité de l'API (ADR 0032). L'API ne sert que du JSON, des téléchargements et des
 * redirections : aucune ressource ne doit être chargée depuis une réponse de l'API (`default-src
 * 'none'`), et aucune réponse ne s'affiche dans un cadre (`frame-ancestors 'none'`).
 */
export function securityHeaders() {
  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
      },
    },
    // Réponses authentifiées : jamais mises en cache par un intermédiaire.
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
  });
}

/** Intergiciels communs de l'API HTTP : en-têtes de sécurité, journal d'accès masqué. */
export function configureApp(app: INestApplication, logger: Logger): void {
  const server = app.getHttpAdapter().getInstance() as {
    disable: (name: string) => void;
    use: (...handlers: unknown[]) => void;
  };
  server.disable('x-powered-by');
  server.use(securityHeaders());
  server.use(httpLogger(logger));
}
