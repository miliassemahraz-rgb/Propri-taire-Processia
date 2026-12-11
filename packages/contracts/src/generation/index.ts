import { z } from 'zod';

/** Contrats de la génération du code de l'application (WP-33, ADR 0046). */

export const GENERATION_STATUSES = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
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
  status: 'passed' | 'failed' | 'timeout' | 'oom' | 'skipped';
  durationMs: number;
}

export interface GenerationCheckDto {
  round: number;
  status: 'passed' | 'failed' | 'timeout' | 'refused' | 'error';
  revision: string;
  simulated: boolean;
  steps: GenerationCheckStepDto[];
  createdAt: string;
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

export interface GenerationDetailDto extends GenerationDto {
  tasks: GenerationTaskDto[];
  checks: GenerationCheckDto[];
  /** Coût cumulé de la version du modèle, toutes générations confondues. */
  versionCostEur: number;
}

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
