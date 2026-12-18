import type { AppModel } from '@processia/model';
import { checkAccessControl } from './access-control.js';
import { checkConformity } from './conformity.js';
import { verifyControlFiles } from './control-files.js';
import { checkDependencies } from './dependencies.js';
import type { CheckReference } from './reference.js';
import { scanSecrets } from './secrets.js';
import {
  renderFindings,
  type FileMap,
  type StaticCheckId,
  type StaticCheckOutcome,
} from './types.js';

export interface StaticCheckOptions {
  reference: CheckReference;
  /** Modèle de l'application : absent, la conformité n'est pas évaluée. */
  model?: AppModel;
  /** Éléments attendus par la conformité (codes) ; absent : tout le modèle (strict). */
  conformityCodes?: ReadonlySet<string>;
  /** Exige les scénarios de bout en bout du périmètre (fin de génération, tests écrits). */
  conformityScenarios?: boolean;
  /** Périmètre des scénarios (codes) ; absent : `conformityCodes`. */
  conformityScenarioCodes?: ReadonlySet<string>;
  /** Projet antérieur à WP-35 : exigences d'avant (voir `isLegacyProject`). */
  conformityLegacy?: boolean;
  /** Paquets ajoutés par décision tracée du consultant. */
  allowDependencies?: readonly string[];
}

export interface StaticChecksResult {
  outcomes: StaticCheckOutcome[];
  /** Dépendances hors liste (nom -> version) à signaler au consultant. */
  missingDependencies: Record<string, string>;
}

/** Ordre des contrôles : l'empreinte d'abord (un fichier de contrôle modifié refuse tout). */
export const STATIC_ORDER: readonly StaticCheckId[] = [
  'control_files',
  'dependencies',
  'secrets',
  'access_control',
  'conformity',
];

export function runStaticChecks(files: FileMap, options: StaticCheckOptions): StaticChecksResult {
  const dependencies = checkDependencies(
    files,
    options.reference.allowlist,
    options.allowDependencies,
  );
  const outcomes: StaticCheckOutcome[] = [
    verifyControlFiles(files, options.reference.controlEntries),
    dependencies.outcome,
    scanSecrets(files, options.reference.secrets),
    checkAccessControl(files),
  ];
  if (options.model !== undefined) {
    outcomes.push(
      checkConformity(files, options.model, {
        ...(options.conformityCodes === undefined ? {} : { codes: options.conformityCodes }),
        ...(options.conformityScenarios === true ? { scenarios: true } : {}),
      }),
    );
  }
  return { outcomes, missingDependencies: dependencies.missing };
}

/** Sortie texte d'un contrôle, donnée à `code.fix` et conservée dans le rapport. */
export function outcomeOutput(result: StaticCheckOutcome): string {
  return renderFindings(result.findings);
}
