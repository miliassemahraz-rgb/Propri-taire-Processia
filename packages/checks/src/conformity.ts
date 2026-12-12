import type { AppElement, AppModel } from '@processia/model';
import { outcome, type FileMap, type Finding, type StaticCheckOutcome } from './types.js';

/**
 * Conformité minimale au modèle (spécification 3.2) : inventaire déterministe, sans IA. Chaque
 * objet, écran, rôle et circuit du modèle (et chaque état d'un circuit) doit être présent dans le
 * code. La convention du projet généré : un commentaire `@model <type>:<clé>` dans le fichier qui
 * réalise l'élément (ex. `// @model app_entity:dossier`), et les états d'un circuit cités par leur
 * clé dans ce même fichier. Les tests et `e2e/` ne comptent pas : un test ne réalise rien.
 */

/** Types d'éléments inventoriés (objets, écrans, rôles, circuits et leurs états). */
export const INVENTORY_KINDS = ['app_entity', 'app_screen', 'app_role', 'app_workflow'] as const;

const MARKER = /@model\s+(app_[a-z_]+):([a-z][a-z0-9_]*)/g;

export interface MarkerSite {
  kind: string;
  key: string;
  path: string;
}

/** Fichiers qui réalisent le modèle : sources de `apps/`, hors tests. */
const isRealisation = (path: string): boolean =>
  /^apps\/.+\.(ts|tsx)$/.test(path) && !/\.(test|spec)\.tsx?$/.test(path);

export function collectMarkers(files: FileMap): MarkerSite[] {
  const sites: MarkerSite[] = [];
  for (const [path, content] of files) {
    if (!isRealisation(path)) continue;
    for (const match of content.matchAll(MARKER)) {
      sites.push({ kind: match[1] ?? '', key: match[2] ?? '', path });
    }
  }
  return sites;
}

const keyOf = (element: AppElement): string | null =>
  'key' in element && typeof element.key === 'string' ? element.key : null;

export interface ConformityOptions {
  /**
   * Éléments attendus, par code. Absent : tous les éléments inventoriés du modèle (mode strict).
   * La génération incrémentale n'exige que les éléments que le plan couvre (PO-411).
   */
  codes?: ReadonlySet<string>;
}

export function checkConformity(
  files: FileMap,
  model: AppModel,
  options: ConformityOptions = {},
): StaticCheckOutcome {
  const sites = collectMarkers(files);
  const findings: Finding[] = [];
  const elements = Object.values(model.elements)
    .filter((element) => (INVENTORY_KINDS as readonly string[]).includes(element.kind))
    .filter((element) => options.codes === undefined || options.codes.has(element.code))
    .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }));
  for (const element of elements) {
    const key = keyOf(element);
    if (key === null) continue;
    const here = sites.filter((site) => site.kind === element.kind && site.key === key);
    if (here.length === 0) {
      findings.push({
        check: 'conformity',
        severity: 'high',
        code: 'ELEMENT_MISSING',
        params: { element: element.code, kind: element.kind, key },
        message: `${element.code} (${element.kind}:${key}) : aucun fichier ne porte le marqueur « @model ${element.kind}:${key} »`,
      });
      continue;
    }
    if (element.kind !== 'app_workflow') continue;
    for (const state of element.states) {
      const found = here.some((site) =>
        new RegExp(`['"\`]${state.key}['"\`]`).test(files.get(site.path) ?? ''),
      );
      if (!found) {
        findings.push({
          check: 'conformity',
          severity: 'high',
          code: 'STATE_MISSING',
          path: here[0]?.path,
          params: { element: element.code, state: state.key, circuit: key },
          message: `${element.code} : l'état « ${state.key} » du circuit ${key} n'apparaît dans aucun fichier du circuit`,
        });
      }
    }
  }
  return outcome('conformity', findings);
}
