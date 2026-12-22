/**
 * Vérification de la documentation produite contre le code et le modèle (WP-40). Elle relit les
 * fichiers écrits, sans se fier au code qui les a produits : chaque rôle a son guide, chaque renvoi
 * vers un écran désigne un écran qui existe (dans le modèle, dans le code, pour le bon rôle), chaque adresse est une page, chaque
 * capture référencée est présente, et la documentation technique couvre objets, circuits, règles et
 * routes.
 */
import { appElementsOfKind, type AppModel, type AppRole, type DocsProse } from '@processia/model';
import type { AppSurface } from './surface.js';

export const DOCUMENTATION_ISSUE_CODES = [
  'ROLE_GUIDE_MISSING',
  'SCREEN_UNKNOWN',
  'SCREEN_NOT_FOR_ROLE',
  'ADDRESS_UNKNOWN',
  'CAPTURE_MISSING',
  'TECHNICAL_INCOMPLETE',
] as const;

export interface DocumentationIssue {
  code: (typeof DOCUMENTATION_ISSUE_CODES)[number];
  file: string;
  /** Élément en cause (code, adresse) : jamais de contenu libre. */
  subject: string;
}

export const guidePath = (roleKey: string): string => `guides/${roleKey}.md`;

/** Écrans du modèle qu'une page du code réalise, par code. */
function realisedScreens(model: AppModel, surface: AppSurface) {
  return new Map(
    appElementsOfKind(model, 'app_screen')
      .filter((s) => surface.screens.has(s.key))
      .map((s) => [s.code, s]),
  );
}

function screenIssue(
  realised: ReturnType<typeof realisedScreens>,
  screenCode: string,
  file: string,
  role: AppRole | undefined,
): DocumentationIssue | null {
  const screen = realised.get(screenCode);
  if (screen === undefined) return { code: 'SCREEN_UNKNOWN', file, subject: screenCode };
  if (role !== undefined && !screen.roleIds.includes(role.id)) {
    return { code: 'SCREEN_NOT_FOR_ROLE', file, subject: screenCode };
  }
  return null;
}

/** Codes d'écran cités par la prose de l'IA pour un rôle. */
export function verifyProse(
  role: AppRole,
  prose: DocsProse,
  model: AppModel,
  surface: AppSurface,
): DocumentationIssue[] {
  const realised = realisedScreens(model, surface);
  const written = [prose.introduction, ...prose.screens.map((s) => s.usage)].join('\n');
  return [...written.matchAll(/\bSCR-\d+\b/g)].flatMap(([screenCode]) => {
    const issue = screenIssue(realised, screenCode, guidePath(role.key), role);
    return issue === null ? [] : [issue];
  });
}

/**
 * Renvois vers un écran écrits par le code : titre d'un écran dans un guide, image, ligne de la table
 * des écrans. Un code cité dans un texte du modèle (libellé, règle) est recopié tel quel : ce n'est
 * pas un renvoi.
 */
const SCREEN_REFERENCES: readonly RegExp[] = [/^### (SCR-\d+) : /gm, /^!\[Écran (SCR-\d+)\]/gm];
const SCREEN_ROW = /^\| (SCR-\d+) \|/gm;
/** Ligne d'image écrite par le code : la seule forme d'image de la documentation. */
const IMAGE_LINE = /^!\[Écran SCR-\d+\]\(\.\.\/(captures\/[^)]+)\)$/gm;

export function verifyDocumentation(
  files: ReadonlyMap<string, Buffer>,
  model: AppModel,
  surface: AppSurface,
): DocumentationIssue[] {
  const issues: DocumentationIssue[] = [];
  const text = (path: string): string => files.get(path)?.toString('utf8') ?? '';
  const realised = realisedScreens(model, surface);
  const pages = new Set(surface.pages);
  const roleByGuide = new Map(
    appElementsOfKind(model, 'app_role').map((role) => [guidePath(role.key), role]),
  );

  for (const [path, role] of roleByGuide) {
    if (!files.has(path)) {
      issues.push({ code: 'ROLE_GUIDE_MISSING', file: path, subject: role.code });
    }
  }

  for (const path of files.keys()) {
    if (!path.endsWith('.md')) continue;
    const content = text(path);
    const role = roleByGuide.get(path);
    const references = path === 'technique/ecrans.md' ? [SCREEN_ROW] : SCREEN_REFERENCES;
    for (const pattern of references) {
      for (const [, screenCode] of content.matchAll(pattern)) {
        const issue = screenIssue(realised, screenCode ?? '', path, role);
        if (issue !== null) issues.push(issue);
      }
    }
    // Adresses citées : lignes « Adresse : `...` », écrans communs et table des écrans.
    const addresses = [
      ...content.matchAll(/^Adresse : `([^`]+)`$/gm),
      ...(role === undefined ? [] : content.matchAll(/^- [^(\n]+\(`(\/[^`]*)`\) : /gm)),
      ...(path === 'technique/ecrans.md' ? content.matchAll(/\| `(\/[^`]*)` \|/g) : []),
    ];
    for (const [, route] of addresses) {
      if (!pages.has(route ?? '')) {
        issues.push({ code: 'ADDRESS_UNKNOWN', file: path, subject: route ?? '' });
      }
    }
    for (const [, image] of content.matchAll(IMAGE_LINE)) {
      if (!files.has(image ?? '')) {
        issues.push({ code: 'CAPTURE_MISSING', file: path, subject: image ?? '' });
      }
    }
  }

  const covers = (path: string, needle: string, subject: string): void => {
    if (!text(path).includes(needle)) {
      issues.push({ code: 'TECHNICAL_INCOMPLETE', file: path, subject });
    }
  };
  for (const e of appElementsOfKind(model, 'app_entity')) {
    covers('technique/modele-de-donnees.md', `## ${e.code} : `, e.code);
  }
  for (const w of appElementsOfKind(model, 'app_workflow')) {
    covers('technique/flux.md', `## ${w.code} : `, w.code);
  }
  for (const r of appElementsOfKind(model, 'app_rule')) {
    covers('technique/regles.md', `## ${r.code} : `, r.code);
  }
  covers('technique/api.md', '# Routes de l’API', 'API');
  if (surface.routes.length === 0) {
    issues.push({ code: 'TECHNICAL_INCOMPLETE', file: 'technique/api.md', subject: 'API' });
  }
  for (const route of surface.routes) covers('technique/api.md', `\`${route.id}\``, route.id);
  return issues;
}
