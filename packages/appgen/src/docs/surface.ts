/**
 * Ce que l'application générée expose réellement (WP-40, ADR 0058) : pages web, écrans du modèle
 * qu'elles réalisent (marqueur `@model app_screen:<clé>`) et routes de l'API. La documentation ne
 * cite que ce qui est lu ici, dans le code approuvé.
 */
import { collectMarkers, scanControllers, type FileMap } from '@processia/checks';
import { appElementsOfKind, type AppModel } from '@processia/model';

export interface ApiRoute {
  /** `GET /cases/:id` */
  id: string;
  method: string;
  path: string;
  controller: string;
  /** `Can`, `Public`, `SessionOnly`, `Authenticated` ou `null`. */
  policy: string | null;
  /** Action exigée par `@Can`. */
  action: string | null;
}

export interface AppSurface {
  /** Adresses des pages web, triées (`/dossiers/[id]`). */
  pages: string[];
  /** Clé d'écran du modèle vers l'adresse de la page qui le réalise. */
  screens: Map<string, string>;
  routes: ApiRoute[];
}

const PAGE = /^apps\/web\/src\/app\/((?:[^/]+\/)*)page\.tsx$/;

/** Adresse d'une page Next.js : les groupes `(x)` n'apparaissent pas. */
export function pageRoute(path: string): string | null {
  const match = PAGE.exec(path);
  if (match === null) return null;
  const segments = (match[1] ?? '').split('/').filter((s) => s !== '' && !/^\(.*\)$/.test(s));
  return `/${segments.join('/')}`;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function readAppSurface(files: FileMap, model: AppModel): AppSurface {
  const pages = [...files.keys()]
    .map(pageRoute)
    .filter((route): route is string => route !== null)
    .sort(compare);
  const marked = new Map<string, string[]>();
  for (const site of collectMarkers(files)) {
    const route = site.kind === 'app_screen' ? pageRoute(site.path) : null;
    if (route !== null) marked.set(site.key, [...(marked.get(site.key) ?? []), route]);
  }
  const screens = new Map<string, string>();
  for (const screen of appElementsOfKind(model, 'app_screen')) {
    const candidates = [...(marked.get(screen.key) ?? [])].sort(compare);
    // Une fiche est la page d'un enregistrement (`[id]`), les autres écrans sa page sans paramètre.
    const wantsRecord = screen.type === 'detail';
    const route =
      candidates.find((c) => c.includes('[') === wantsRecord) ?? candidates[0] ?? undefined;
    if (route !== undefined) screens.set(screen.key, route);
  }
  const routes: ApiRoute[] = [];
  for (const [path, source] of files) {
    if (!/^apps\/api\/src\/.*\.controller\.ts$/.test(path)) continue;
    for (const route of scanControllers(source)) {
      const policy = route.policy?.name ?? null;
      routes.push({
        id: route.id,
        method: route.id.split(' ')[0] ?? '',
        path: `/${route.path}`,
        controller: route.controller,
        policy,
        action:
          policy === 'Can'
            ? (/['"]([^'"]+)['"]/.exec(route.policy?.args ?? '')?.[1] ?? null)
            : null,
      });
    }
  }
  routes.sort((a, b) => compare(a.path, b.path) || compare(a.method, b.method));
  return { pages, screens, routes };
}
