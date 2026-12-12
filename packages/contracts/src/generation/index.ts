import { z } from 'zod';

/** Contrats de la génération du code de l'application (WP-33, ADR 0046). */

export const GENERATION_STATUSES = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
  'reviewing',
  'paused_budget',
  'failed',
  'completed',
  'cancelled',
] as const;
export type GenerationStatusDto = (typeof GENERATION_STATUSES)[number];

/** Plafond de coût IA par génération, en euros [PO-306]. */
export const DEFAULT_GENERATION_BUDGET_EUR = 20;

export const startGenerationSchema = z.object({
  /** Plafond de cette génération ; absent : valeur de la configuration (20 € [PO-306]). */
  capEur: z.number().positive().max(1000).optional(),
});
export type StartGenerationRequest = z.infer<typeof startGenerationSchema>;

export interface GenerationTaskDto {
  id: string;
  seq: number;
  key: string;
  kind: 'write' | 'fix';
  title: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  /** Fichiers prévus par le plan (écriture). */
  plannedFiles: string[];
  /** Éléments du modèle réalisés (codes). */
  covers: string[];
  commit: string | null;
  costEur: number;
  changedPaths: string[];
  missingDependencies: string[];
  error: string | null;
}

export interface GenerationCheckStepDto {
  command: string;
  script: string | null;
  /** Catégorie de la spécification 3.2 (`tests`, `accessibility`, `secrets`…) ; `null` pour d'anciens rapports. */
  category: string | null;
  status: 'passed' | 'failed' | 'timeout' | 'oom' | 'skipped';
  durationMs: number;
}

export interface GenerationCheckDto {
  round: number;
  status: 'passed' | 'failed' | 'timeout' | 'refused' | 'error';
  revision: string;
  simulated: boolean;
  steps: GenerationCheckStepDto[];
  /** Constats des contrôles de Processia, sans valeur ni contenu : code, emplacement et paramètres. */
  findings: GenerationCheckFindingDto[];
  /** Dépendances hors liste blanche : le consultant peut décider de les ajouter (décision tracée). */
  missingDependencies: { name: string; version: string }[];
  createdAt: string;
}

/**
 * Constat d'un contrôle de Processia : code stable, emplacement et paramètres ; la page construit
 * le texte (`generation.finding.<code>`). Jamais une valeur secrète ni du code du projet.
 */
export interface GenerationCheckFindingDto {
  check: string;
  code: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  path: string | null;
  line: number | null;
  params: Record<string, string | number>;
}

export interface GenerationDto {
  id: string;
  modelVersion: number;
  previousModelVersion: number;
  resumesId: string | null;
  status: GenerationStatusDto;
  capEur: number;
  spentEur: number;
  /** Estimation de coût affichée avec le plan. */
  estimateEur: number | null;
  planSummary: string | null;
  branch: string;
  fixRounds: Record<string, number>;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export const REVIEW_VERDICTS = ['ok', 'concerns', 'blocking'] as const;
export type ReviewVerdictDto = (typeof REVIEW_VERDICTS)[number];
export const REVIEW_SEVERITIES_DTO = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type ReviewSeverityDto = (typeof REVIEW_SEVERITIES_DTO)[number];

export interface ReviewFindingDto {
  severity: ReviewSeverityDto;
  category: string;
  path: string | null;
  title: string;
  detail: string;
  recommendation: string;
}

/** Relecture IA séparée (`code.review`) de la dernière révision. */
export interface GenerationReviewDto {
  revision: string;
  verdict: ReviewVerdictDto;
  summary: string;
  findings: ReviewFindingDto[];
  /** Constats critiques ou hauts : le consultant doit en prendre connaissance pour approuver. */
  blockingFindings: number;
  costEur: number;
  createdAt: string;
}

/** Décision du consultant sur le code : approbation ou demande de correction. */
export interface GenerationDecisionDto {
  decision: 'approved' | 'correction_requested';
  revision: string;
  message: string | null;
  acknowledgedFindings: boolean;
  createdAt: string;
}

/** Recette (WP-37) : impossible sans l'approbation du code relu. */
export const RECETTE_BLOCKERS = ['NOT_COMPLETED', 'NOT_REVIEWED', 'NOT_APPROVED'] as const;
export type RecetteBlockerDto = (typeof RECETTE_BLOCKERS)[number];

export interface RecetteGateDto {
  allowed: boolean;
  reason: RecetteBlockerDto | null;
  /** Révision approuvée (12 caractères) quand la recette est possible. */
  revision: string | null;
}

export interface GenerationDetailDto extends GenerationDto {
  tasks: GenerationTaskDto[];
  checks: GenerationCheckDto[];
  /** Dernière relecture IA ; `null` avant la fin des contrôles. */
  review: GenerationReviewDto | null;
  decisions: GenerationDecisionDto[];
  recette: RecetteGateDto;
  /** Coût cumulé de la version du modèle, toutes générations confondues. */
  versionCostEur: number;
}

export interface GenerationDiffFileDto {
  path: string;
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  /** Différence unifiée (bornée) ; vide pour un binaire. */
  patch: string;
  truncated: boolean;
}

/** Différence du code de la génération, par fichier (relecture du consultant). */
export interface GenerationDiffDto {
  revision: string;
  files: GenerationDiffFileDto[];
  additions: number;
  deletions: number;
}

export const approveCodeSchema = z.object({
  /** Le consultant a lu les constats critiques ou hauts de la relecture IA. */
  acknowledgeFindings: z.boolean().default(false),
});
export type ApproveCodeRequest = z.infer<typeof approveCodeSchema>;

export const requestCorrectionSchema = z.object({
  message: z.string().trim().min(1).max(2_000),
  /** Plafond du nouveau passage (€) ; absent : la valeur de la configuration. */
  capEur: z.number().positive().max(1000).optional(),
});
export type RequestCorrectionRequest = z.infer<typeof requestCorrectionSchema>;

export interface GenerationEstimateDto {
  tasks: number;
  lowEur: number;
  expectedEur: number;
  highEur: number;
  /** Nombre de générations de la taille du plafond pour couvrir l'attendu. */
  relaunches: number;
}

export interface GenerationOverviewDto {
  /** Version du modèle de l'application qui sera générée (tête). */
  headVersion: number;
  /** Version dont le code existe déjà (dernière génération terminée), 0 si aucune. */
  generatedVersion: number;
  /** Erreurs de cohérence : le modèle ne peut pas être généré tant qu'il y en a [PO-344]. */
  coherenceErrors: number;
  capEurDefault: number;
  /** Estimation d'une génération complète du modèle de la tête. */
  estimate: GenerationEstimateDto | null;
  /** `true` : contrôles simulés (démonstration), jamais en production. */
  simulatedChecks: boolean;
  /** Coût cumulé par version du modèle. */
  versionCosts: { modelVersion: number; costEur: number; generations: number }[];
  generations: GenerationDto[];
}
