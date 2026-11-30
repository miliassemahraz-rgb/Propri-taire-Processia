import 'reflect-metadata';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { AUTHENTICATED_KEY, PUBLIC_KEY, SESSION_ONLY_KEY } from '../auth/http.js';
import { CAN_KEY } from './decorators.js';

/**
 * Revue des gardes (WP-25, critère 1) : le test énumère toutes les routes Nest de `AppModule` et
 * échoue si l'une n'a pas de politique déclarée, c'est-à-dire ni `@Can(action)` (matrice des
 * droits), ni `@Public()` (sans session), ni `@SessionOnly()` (étapes de connexion), ni
 * `@Authenticated()` (compte connecté, filtrage par le service). Une nouvelle route oubliée fait
 * donc échouer la suite.
 */

const REQUEST_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

interface Route {
  controller: string;
  handler: string;
  verb: string;
  path: string;
  can: string | undefined;
  isPublic: boolean;
  sessionOnly: boolean;
  authenticated: boolean;
}

type Ctor = abstract new (...args: never[]) => unknown;

type ModuleRef = { module?: unknown } | (new () => unknown);

function collectControllers(root: unknown): Ctor[] {
  const seen = new Set<unknown>();
  const controllers: Ctor[] = [];
  const visit = (ref: ModuleRef): void => {
    const target = (typeof ref === 'function' ? ref : ref.module) as Ctor | undefined;
    if (target === undefined || seen.has(target)) return;
    seen.add(target);
    const own = (Reflect.getMetadata('controllers', target) ?? []) as Ctor[];
    controllers.push(...own);
    for (const imported of (Reflect.getMetadata('imports', target) ?? []) as ModuleRef[]) {
      visit(imported);
    }
  };
  visit(root as ModuleRef);
  return controllers;
}

function joinPath(...parts: unknown[]): string {
  const flat = parts.flatMap((part) => (Array.isArray(part) ? part : [part]));
  return (
    '/' +
    flat
      .filter((part): part is string => typeof part === 'string')
      .map((part) => part.replace(/^\/+|\/+$/g, ''))
      .filter((part) => part.length > 0)
      .join('/')
  );
}

function listRoutes(): Route[] {
  const routes: Route[] = [];
  for (const controller of collectControllers(AppModule)) {
    const prefix: unknown = Reflect.getMetadata(PATH_METADATA, controller);
    const proto = controller.prototype as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
      if (method === undefined) continue;
      const read = (key: string): unknown =>
        Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, controller);
      routes.push({
        controller: controller.name,
        handler: name,
        verb: REQUEST_METHODS[method as number] ?? String(method),
        path: joinPath(prefix, Reflect.getMetadata(PATH_METADATA, handler)),
        can: read(CAN_KEY) as string | undefined,
        isPublic: read(PUBLIC_KEY) === true,
        sessionOnly: read(SESSION_ONLY_KEY) === true,
        authenticated: read(AUTHENTICATED_KEY) === true,
      });
    }
  }
  return routes;
}

const label = (route: Route): string =>
  `${route.verb} ${route.path} (${route.controller}.${route.handler})`;

describe('revue des gardes : politique déclarée sur chaque route', () => {
  const routes = listRoutes();

  it('énumère les routes de l’API', () => {
    expect(routes.length).toBeGreaterThan(90);
  });

  it('chaque route déclare @Can, @Public, @SessionOnly ou @Authenticated', () => {
    const undeclared = routes
      .filter((r) => r.can === undefined && !r.isPublic && !r.sessionOnly && !r.authenticated)
      .map(label);
    expect(undeclared).toEqual([]);
  });

  it('les routes publiques sont exactement la liste connue', () => {
    expect(
      routes
        .filter((r) => r.isPublic)
        .map(label)
        .sort(),
    ).toEqual(
      [
        'GET /health (HealthController.get)',
        'POST /auth/login (AuthController.login)',
        'POST /invitations/:token/accept (InvitationsController.accept)',
      ].sort(),
    );
  });

  it('les routes sans double authentification sont celles des étapes de connexion', () => {
    expect(
      routes
        .filter((r) => r.sessionOnly)
        .map(label)
        .sort(),
    ).toEqual(
      [
        'POST /auth/mfa/verify (AuthController.verify)',
        'POST /auth/mfa/enroll (AuthController.enroll)',
        'POST /auth/mfa/confirm (AuthController.confirm)',
        'POST /auth/recovery (AuthController.recovery)',
        'POST /auth/logout (AuthController.logout)',
        'GET /me (MeController.me)',
      ].sort(),
    );
  });

  it('une écriture sur une mission exige toujours un droit de la matrice', () => {
    const weak = routes
      .filter(
        (r) =>
          r.path.includes(':missionId') &&
          r.verb !== 'GET' &&
          r.verb !== 'HEAD' &&
          r.can === undefined,
      )
      .map(label);
    expect(weak).toEqual([]);
  });

  it('@Authenticated est réservé aux lectures de mission et aux actions personnelles', () => {
    expect(
      routes
        .filter((r) => r.authenticated)
        .map(label)
        .sort(),
    ).toEqual(
      [
        'GET /missions (MissionsController.list)',
        'GET /missions/:missionId (MissionsController.get)',
        'GET /missions/:missionId/ai-status (AiStatusController.status)',
        'GET /notifications (NotificationsController.list)',
        'POST /notifications/read (NotificationsController.read)',
      ].sort(),
    );
  });
});
