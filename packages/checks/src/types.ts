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

/**
 * Constat d'un contrôle. Le message ne contient jamais la valeur d'un secret ni du contenu métier :
 * un chemin, une ligne, une catégorie et, pour les dépendances, un nom de paquet.
 */
export interface Finding {
  check: StaticCheckId;
  severity: Severity;
  code: string;
  path?: string;
  line?: number;
  message: string;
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
