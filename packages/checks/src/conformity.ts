import {
  enumerateProcessScenarios,
  markerKey,
  type AppElement,
  type AppModel,
  type AppPermission,
} from '@processia/model';
import {
  outcome,
  type FileMap,
  type Finding,
  type FindingCode,
  type StaticCheckOutcome,
} from './types.js';

/**
 * Conformité minimale au modèle (spécification 3.2) : inventaire déterministe, sans IA. Chaque
 * objet, écran, rôle, circuit, règle, droit, notification et exception du modèle doit être présent
 * dans le code. La convention du projet généré : un commentaire `@model <type>:<clé>` dans le
 * fichier qui réalise l'élément (ex. `// @model app_entity:dossier`) ; un élément sans clé (un
 * droit `PRM-08`) se désigne par son code en minuscules (`app_permission:prm_08`). Les détails du
 * modèle sont cités entre guillemets dans ce même fichier : états et transitions d'un circuit,
 * colonnes d'une table de décision, champs restreints et rôles destinataires d'une délégation,
 * rôles des étapes d'une exception. Les tests ne comptent pas : un test ne réalise rien.
 *
 * Scénarios (WP-35) : chaque chemin d'un circuit et chaque circuit d'exception du périmètre
 * s'énumère à partir du modèle ; un test `e2e/tests/*.spec.ts` le porte par `// @scenario <id>`.
 */

/** Types d'éléments inventoriés (objets, écrans, rôles, circuits et leurs états). */
export const INVENTORY_KINDS = [
  'app_entity',
  'app_screen',
  'app_role',
  'app_workflow',
  'app_rule',
  'app_permission',
  'app_notification',
  'app_exception',
] as const;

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

const SCENARIO_MARKER = /@scenario\s+([a-z][a-z0-9_]*:[a-z0-9_>]+)/g;
const isScenarioFile = (path: string): boolean => /^e2e\/tests\/.+\.spec\.ts$/.test(path);

/** Identifiants de scénarios portés par les tests de bout en bout. */
export function collectScenarioMarkers(files: FileMap): Set<string> {
  const found = new Set<string>();
  for (const [path, content] of files) {
    if (!isScenarioFile(path)) continue;
    for (const match of content.matchAll(SCENARIO_MARKER)) found.add(match[1] ?? '');
  }
  return found;
}

const quoted = (name: string, text: string): boolean =>
  new RegExp(`['"\`]${name}['"\`]`).test(text);

export interface ConformityOptions {
  /**
   * Éléments attendus, par code. Absent : tous les éléments inventoriés du modèle (mode strict).
   * La génération incrémentale n'exige que les éléments que le plan couvre (PO-411).
   */
  codes?: ReadonlySet<string>;
  /** Exige un scénario `@scenario` par chemin de circuit et par exception du périmètre. */
  scenarios?: boolean;
}

type Detail = { code: FindingCode; what: string; name: string };

/** Détails du modèle à retrouver, cités entre guillemets, dans le fichier qui réalise l'élément. */
function detailsOf(element: AppElement, model: AppModel): Detail[] {
  const roleKey = (id: string): string => {
    const role = Object.values(model.elements).find((e) => e.id === id);
    return role === undefined ? id : markerKey(role);
  };
  switch (element.kind) {
    case 'app_workflow':
      return [
        ...element.states.map((s) => ({
          code: 'STATE_MISSING' as const,
          what: 'état',
          name: s.key,
        })),
        ...element.transitions.map((t) => ({
          code: 'TRANSITION_MISSING' as const,
          what: 'transition',
          name: t.key,
        })),
      ];
    case 'app_rule':
      return [...element.inputs, ...element.outputs].map((column) => ({
        code: 'RULE_COLUMN_MISSING' as const,
        what: 'colonne',
        name: column.key,
      }));
    case 'app_permission':
      return permissionDetails(element, roleKey);
    case 'app_exception':
      return element.circuit.map((step) => ({
        code: 'EXCEPTION_STEP_MISSING' as const,
        what: 'étape',
        name: roleKey(step.roleId),
      }));
    default:
      return [];
  }
}

function permissionDetails(element: AppPermission, roleKey: (id: string) => string): Detail[] {
  return [
    ...element.fieldRestrictions.map((r) => ({
      code: 'FIELD_RESTRICTION_MISSING' as const,
      what: 'champ restreint',
      name: r.fieldKey,
    })),
    ...element.delegations.map((d) => ({
      code: 'DELEGATION_MISSING' as const,
      what: 'délégation vers',
      name: roleKey(d.toRoleId),
    })),
  ];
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
    const key = markerKey(element);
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
    for (const detail of detailsOf(element, model)) {
      if (here.some((site) => quoted(detail.name, files.get(site.path) ?? ''))) continue;
      findings.push({
        check: 'conformity',
        severity: 'high',
        code: detail.code,
        path: here[0]?.path,
        params:
          detail.code === 'STATE_MISSING'
            ? { element: element.code, state: detail.name, circuit: key }
            : { element: element.code, name: detail.name, key },
        message: `${element.code} : ${detail.what} « ${detail.name} » de ${key} absent des fichiers qui réalisent l'élément`,
      });
    }
  }
  if (options.scenarios === true) {
    const present = collectScenarioMarkers(files);
    for (const scenario of enumerateProcessScenarios(
      model,
      options.codes === undefined ? {} : { codes: options.codes },
    )) {
      if (present.has(scenario.id)) continue;
      findings.push({
        check: 'conformity',
        severity: 'high',
        code: 'SCENARIO_MISSING',
        params: { scenario: scenario.id },
        message: `Scénario « ${scenario.id} » : aucun test e2e/tests/*.spec.ts ne porte « @scenario ${scenario.id} »`,
      });
    }
  }
  return outcome('conformity', findings);
}
