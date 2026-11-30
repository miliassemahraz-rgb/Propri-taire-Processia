import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { POLICY_KEY, type RoutePolicy } from './decorators.js';

interface Route {
  id: string;
  policy: RoutePolicy | undefined;
}

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

function collectModules(module: object, seen = new Set<object>()): object[] {
  if (seen.has(module)) return [];
  seen.add(module);
  const imports = (Reflect.getMetadata('imports', module) as object[] | undefined) ?? [];
  return [module, ...imports.flatMap((child) => collectModules(child, seen))];
}

/** Énumère toutes les routes Nest de l'application, avec leur politique. */
function listRoutes(): Route[] {
  const routes: Route[] = [];
  for (const module of collectModules(AppModule)) {
    const controllers =
      (Reflect.getMetadata('controllers', module) as (new () => object)[] | undefined) ?? [];
    for (const controller of controllers) {
      const base = (Reflect.getMetadata('path', controller) as string | undefined) ?? '';
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = (controller.prototype as Record<string, unknown>)[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata('method', handler) as number | undefined;
        if (method === undefined) continue;
        const path = (Reflect.getMetadata('path', handler) as string | undefined) ?? '';
        routes.push({
          id: `${METHODS[method]} /${[base, path].filter((part) => part !== '' && part !== '/').join('/')}`,
          policy: Reflect.getMetadata(POLICY_KEY, handler) as RoutePolicy | undefined,
        });
      }
    }
  }
  return routes;
}

const idsOf = (kind: RoutePolicy['kind']) =>
  listRoutes()
    .filter((route) => route.policy?.kind === kind)
    .map((route) => route.id)
    .sort();

describe('politique de chaque route', () => {
  it('énumère les routes de l’application', () => {
    expect(listRoutes().length).toBeGreaterThan(30);
  });

  it('chaque route déclare @Can, @Public, @SessionOnly ou @Authenticated', () => {
    const missing = listRoutes()
      .filter((route) => route.policy === undefined)
      .map((route) => route.id);
    expect(missing).toEqual([]);
  });

  it('les routes publiques sont figées (toute nouvelle route publique exige une décision)', () => {
    expect(idsOf('public')).toEqual(['GET /health', 'POST /auth/login']);
  });

  it('les routes de connexion partielle sont figées', () => {
    expect(idsOf('session_only')).toEqual([
      'GET /auth/me',
      'POST /auth/logout',
      'POST /auth/totp/enrol',
      'POST /auth/totp/enrol/confirm',
      'POST /auth/totp/verify',
    ]);
  });

  it('les routes « tout utilisateur connecté » sont figées et ne touchent pas aux dossiers', () => {
    const ids = idsOf('authenticated');
    expect(ids).toEqual([
      'GET /notifications',
      'POST /auth/password',
      'POST /notifications/:id/read',
      'POST /notifications/read-all',
    ]);
    expect(ids.some((id) => id.includes('cases') || id.includes('documents'))).toBe(false);
  });

  it('toute route de dossier, de document ou d’administration exige une action de la matrice', () => {
    const guarded = listRoutes().filter((route) =>
      /\/(cases|documents|users|audit|retention|delegations)/.test(route.id),
    );
    expect(guarded.length).toBeGreaterThan(15);
    for (const route of guarded) expect(route.policy?.kind, route.id).toBe('can');
  });
});
