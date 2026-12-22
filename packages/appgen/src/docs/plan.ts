/**
 * Écrans à capturer (WP-40) : pour chaque rôle, les écrans de son guide que le code réalise. Une
 * capture montre ce que ce rôle voit, avec ses droits : elle n'est jamais reprise dans le guide
 * d'un autre rôle.
 */
import { appElementsOfKind, type AppModel } from '@processia/model';
import type { AppSurface } from './surface.js';

export interface CaptureShot {
  code: string;
  /** Clé du rôle dont le compte ouvre l'écran. */
  role: string;
  route: string;
  /** Pour une fiche (`/x/[id]`) : la liste (`/x`) d'où l'on ouvre le premier enregistrement. */
  listRoute: string | null;
}

/** Identifiant d'une capture : `<clé de rôle>/<code d'écran>`. */
export const captureKey = (role: string, code: string): string => `${role}/${code}`;

export function buildCapturePlan(model: AppModel, surface: AppSurface): CaptureShot[] {
  const screens = appElementsOfKind(model, 'app_screen');
  return appElementsOfKind(model, 'app_role').flatMap((role) =>
    screens.flatMap((screen) => {
      const route = surface.screens.get(screen.key);
      if (route === undefined || !screen.roleIds.includes(role.id)) return [];
      const at = route.indexOf('/[');
      return [
        {
          code: screen.code,
          role: role.key,
          route,
          listRoute: at < 0 ? null : route.slice(0, at),
        },
      ];
    }),
  );
}
