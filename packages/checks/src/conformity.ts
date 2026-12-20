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
  'app_document_type',
  'app_indicator',
  'app_retention',
] as const;

/** Familles inventoriées avant WP-35 : seules exigées d'un projet antérieur. */
const LEGACY_KINDS: readonly string[] = ['app_entity', 'app_screen', 'app_role', 'app_workflow'];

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

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

const quoted = (name: string, text: string): boolean =>
  new RegExp(`['"\`]${escapeRegExp(name)}['"\`]`).test(text);

export interface ConformityOptions {
  /**
   * Éléments attendus, par code. Absent : tous les éléments inventoriés du modèle (mode strict).
   * La génération incrémentale n'exige que les éléments que le plan couvre (PO-411).
   */
  codes?: ReadonlySet<string>;
  /** Exige un scénario `@scenario` par chemin de circuit et par exception du périmètre. */
  scenarios?: boolean;
  /** Périmètre des scénarios (codes) ; absent : celui de `codes`. */
  scenarioCodes?: ReadonlySet<string>;
  /**
   * Projet antérieur à WP-35 : seuls les objets, écrans, rôles, circuits et états sont exigés,
   * comme avant ; ni familles nouvelles, ni transitions, ni détails, ni scénarios.
   */
  legacy?: boolean;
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
    case 'app_document_type':
      return element.acceptedMimes.map((mime) => ({
        code: 'DOCUMENT_MIME_MISSING' as const,
        what: 'format accepté',
        name: mime,
      }));
    case 'app_indicator':
      return [element.fromStateKey, element.toStateKey, element.stateKey]
        .filter((state): state is string => state !== undefined)
        .map((state) => ({
          code: 'INDICATOR_STATE_MISSING' as const,
          what: 'état observé',
          name: state,
        }));
    case 'app_retention':
      return [
        {
          code: 'RETENTION_ACTION_MISSING' as const,
          what: 'action à l’échéance',
          name: element.onExpiry,
        },
      ];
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

/** Familles apparues avec WP-36. */
const WP36_KINDS: readonly string[] = ['app_document_type', 'app_indicator', 'app_retention'];

export function checkConformity(
  files: FileMap,
  model: AppModel,
  options: ConformityOptions = {},
): StaticCheckOutcome {
  const sites = collectMarkers(files);
  const findings: Finding[] = [];
  // Sans plan (portée complète), les familles de WP-36 ne sont exigées que si le code en porte déjà
  // les marqueurs : un projet de WP-35 n'a jamais reçu l'ordre de les réaliser.
  const present = new Set(sites.map((site) => site.kind));
  const kinds: readonly string[] =
    options.legacy === true
      ? LEGACY_KINDS
      : options.codes !== undefined
        ? INVENTORY_KINDS
        : INVENTORY_KINDS.filter((kind) => !WP36_KINDS.includes(kind) || present.has(kind));
  const elements = Object.values(model.elements)
    .filter((element) => kinds.includes(element.kind))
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
      if (options.legacy === true && detail.code !== 'STATE_MISSING') continue;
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
  if (options.scenarios === true && options.legacy !== true) {
    const present = collectScenarioMarkers(files);
    const scenarioCodes = options.scenarioCodes ?? options.codes;
    for (const scenario of enumerateProcessScenarios(
      model,
      scenarioCodes === undefined ? {} : { codes: scenarioCodes },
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

/** Familles apparues avec WP-35 (droits, règles, notifications, exceptions) et WP-36 (documents, indicateurs, conservation). */
const NEW_KINDS = new Set([
  'app_rule',
  'app_permission',
  'app_notification',
  'app_exception',
  'app_document_type',
  'app_indicator',
  'app_retention',
]);

/**
 * Un projet est antérieur à WP-35 quand le plan courant ne couvre aucune famille nouvelle et que le
 * code ne porte encore aucun marqueur de ces familles ni de scénario : il reste évalué comme avant
 * (une correction qui ne touche pas ces éléments ne doit pas échouer sur de nouvelles exigences).
 */
export function isLegacyProject(
  files: FileMap,
  model: AppModel,
  plannedCodes: ReadonlySet<string>,
): boolean {
  const planned = Object.values(model.elements).some(
    (element) => plannedCodes.has(element.code) && NEW_KINDS.has(element.kind),
  );
  if (planned) return false;
  if (collectScenarioMarkers(files).size > 0) return false;
  return !collectMarkers(files).some((site) => NEW_KINDS.has(site.kind));
}
