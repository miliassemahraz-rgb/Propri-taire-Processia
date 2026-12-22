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
  /**
   * Segments qui, à la place d'un identifiant (`/x/[id]`), désignent une page fixe (`/x/nouveau`) et
   * non un enregistrement à ouvrir.
   */
  reserved: string[];
  /** Écran de saisie : la capture montre son formulaire, même placé sous une liste. */
  form?: boolean;
}

/** Identifiant d'une capture : `<clé de rôle>/<code d'écran>`. */
export const captureKey = (role: string, code: string): string => `${role}/${code}`;

/** Noms usuels d'une page de création, même absente des pages lues. */
const CREATION_PAGES = ['nouveau', 'nouvelle', 'creer', 'new'];

/** Pages fixes voisines d'un identifiant de la route. */
function reservedOf(route: string, surface: AppSurface): string[] {
  const segments = route.split('/');
  const found = new Set<string>();
  segments.forEach((segment, i) => {
    if (!segment.startsWith('[')) return;
    for (const page of surface.pages) {
      const other = page.split('/');
      const sibling = other[i];
      if (sibling === undefined || sibling.startsWith('[')) continue;
      if (other.slice(0, i).join('/') === segments.slice(0, i).join('/')) found.add(sibling);
    }
    for (const name of CREATION_PAGES) found.add(name);
  });
  return [...found].sort();
}

export function buildCapturePlan(model: AppModel, surface: AppSurface): CaptureShot[] {
  const screens = appElementsOfKind(model, 'app_screen');
  return appElementsOfKind(model, 'app_role').flatMap((role) =>
    screens.flatMap((screen) => {
      const route = surface.screens.get(screen.key);
      if (route === undefined || !screen.roleIds.includes(role.id)) return [];
      const shot: CaptureShot = {
        code: screen.code,
        role: role.key,
        route,
        reserved: reservedOf(route, surface),
      };
      return [screen.type === 'form' ? { ...shot, form: true } : shot];
    }),
  );
}
