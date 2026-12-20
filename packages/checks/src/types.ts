/** Fichiers texte d'un projet généré : chemin relatif (`/`) vers contenu. */
export type FileMap = ReadonlyMap<string, string>;

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Contrôles exécutés par Processia sur les fichiers (aucun code du projet n'est lancé). */
export const STATIC_CHECK_IDS = [
  'control_files',
  'secrets',
  'dependencies',
  'access_control',
  'conformity',
] as const;
export type StaticCheckId = (typeof STATIC_CHECK_IDS)[number];

/** Codes stables des constats : chacun a son texte `generation.finding.<code>` dans `@processia/i18n`. */
export const FINDING_CODES = [
  'CONTROL_FILE_MODIFIED',
  'CONTROL_FILE_REMOVED',
  'CONTROL_FILE_ADDED',
  'SENSITIVE_FILE',
  'SECRET_DETECTED',
  'PACKAGE_JSON_INVALID',
  'DEPENDENCY_FORBIDDEN',
  'DEPENDENCY_NOT_ALLOWED',
  'DEPENDENCY_VERSION_NOT_EXACT',
  'DEPENDENCY_VERSION_DIFFERS',
  'DEPENDENCY_OVERRIDE',
  'ROUTE_WITHOUT_POLICY',
  'PUBLIC_ROUTE_UNLISTED',
  'UNKNOWN_ACTION',
  'ELEMENT_MISSING',
  'STATE_MISSING',
  'TRANSITION_MISSING',
  'RULE_COLUMN_MISSING',
  'FIELD_RESTRICTION_MISSING',
  'DELEGATION_MISSING',
  'EXCEPTION_STEP_MISSING',
  'DOCUMENT_MIME_MISSING',
  'INDICATOR_STATE_MISSING',
  'RETENTION_ACTION_MISSING',
  'SCENARIO_MISSING',
] as const;
export type FindingCode = (typeof FINDING_CODES)[number];

/**
 * Constat d'un contrôle. Le message ne contient jamais la valeur d'un secret ni du contenu métier :
 * un chemin, une ligne, une catégorie et, pour les dépendances, un nom de paquet.
 */
export interface Finding {
  check: StaticCheckId;
  severity: Severity;
  code: FindingCode;
  path?: string;
  line?: number;
  /** Paramètres du constat (nom de paquet, route, élément…) : jamais une valeur secrète ni du code. */
  params?: Record<string, string | number>;
  /**
   * Texte à destination de `code.fix` (jamais affiché tel quel). L'interface construit le sien
   * depuis `code` et `params` (`generation.finding.<code>`).
   */
  message: string;
}

/** Constat structuré, tel que conservé dans le rapport et affiché par la page. */
export interface StructuredFinding {
  severity: Severity;
  code: string;
  path?: string;
  line?: number;
  params?: Record<string, string | number>;
}

export function structureFindings(findings: readonly Finding[]): StructuredFinding[] {
  return findings.map((finding) => ({
    severity: finding.severity,
    code: finding.code,
    ...(finding.path === undefined ? {} : { path: finding.path }),
    ...(finding.line === undefined ? {} : { line: finding.line }),
    ...(finding.params === undefined ? {} : { params: finding.params }),
  }));
}

export interface StaticCheckOutcome {
  id: StaticCheckId;
  status: 'passed' | 'failed';
  findings: Finding[];
}

/** Un constat de gravité haute ou critique bloque ; moyenne ou basse : signalée seulement. */
export const isBlocking = (finding: Finding): boolean =>
  finding.severity === 'critical' || finding.severity === 'high';

export function outcome(id: StaticCheckId, findings: Finding[]): StaticCheckOutcome {
  return { id, status: findings.some(isBlocking) ? 'failed' : 'passed', findings };
}

/** Texte lisible des constats (sortie du contrôle donnée à `code.fix`). */
export function renderFindings(findings: readonly Finding[]): string {
  return findings
    .map((finding) => {
      const where =
        finding.path === undefined
          ? ''
          : `${finding.path}${finding.line === undefined ? '' : `:${String(finding.line)}`} : `;
      return `[${finding.severity}] ${finding.code} : ${where}${finding.message}`;
    })
    .join('\n');
}
