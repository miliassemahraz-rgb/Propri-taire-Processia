import type { PipelineDef, PlanTask, ReviewFinding, StructuredRequest } from '@processia/ai';
import type { CheckCategory, StructuredFinding } from '@processia/checks';

/** Plafond de coût IA d'une génération, en euros [PO-306]. */
export const DEFAULT_BUDGET_EUR = 20;
/** Tours de correction par contrôle en échec [PO-318]. */
export const MAX_FIX_ROUNDS = 3;
/** Nombre de tâches d'écriture entre deux passages des contrôles. */
export const DEFAULT_CHECK_BATCH = 5;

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
export type GenerationStatus = (typeof GENERATION_STATUSES)[number];

/** États dans lesquels une génération travaille (une seule à la fois par mission). */
export const ACTIVE_STATUSES: readonly GenerationStatus[] = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
  'reviewing',
];

export const TASK_STATUSES = ['pending', 'running', 'done', 'failed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Codes d'échec stables d'une génération (jamais de contenu du projet). */
export type GenerationErrorCode =
  | 'MODEL_INCOHERENT'
  | 'NOTHING_TO_GENERATE'
  | 'PLAN_FAILED'
  | 'TASK_FAILED'
  | 'CHANGES_REFUSED'
  | 'CHECKS_FAILED'
  | 'CHECKS_REFUSED'
  | 'CHECKS_ERROR'
  | 'CONTROL_FILES_MODIFIED'
  | 'REVIEW_FAILED'
  | 'CORRECTION_NO_CHANGE'
  | 'CORRECTION_REFUSED'
  | 'BUDGET_EXCEEDED'
  | 'TIMEOUT'
  | 'STALE'
  | 'JOB_ENQUEUE_FAILED'
  | 'INTERNAL';

export interface GenerationTask {
  id: string;
  /** Ordre d'exécution (à partir de 1). */
  seq: number;
  /** `T01`… pour l'écriture ; `F01`… pour une correction. */
  key: string;
  kind: 'write' | 'fix';
  title: string;
  status: TaskStatus;
  /** Tâche du plan (écriture) ; absente pour une correction. */
  plan: PlanTask | null;
  commit: string | null;
  costEur: number;
  aiCallId: string | null;
  changedPaths: string[];
  missingDependencies: string[];
  error: string | null;
}

export interface CheckStepSummary {
  command: string;
  script?: string;
  /** Catégorie de la spécification 3.2 (absente des rapports d'avant WP-34). */
  category?: CheckCategory;
  status: 'passed' | 'failed' | 'timeout' | 'oom' | 'skipped';
  durationMs: number;
  /** Fin de la sortie (tronquée) ; jamais journalisée. */
  output: string;
  /** Constats structurés d'un contrôle de Processia (code, emplacement, paramètres) : la page les met en mots. */
  findings?: StructuredFinding[];
}

export interface CheckReport {
  status: 'passed' | 'failed' | 'timeout' | 'refused' | 'error';
  steps: CheckStepSummary[];
  refusals: { code: string; subject: string; detail: string }[];
  /** Clé S3 du rapport complet du runner. */
  reportKey: string | null;
  /** Dépendances hors liste blanche (nom -> version) : signalées au consultant, jamais ajoutées par l'IA. */
  missingDependencies?: Record<string, string>;
  /** Vrai pour le vérificateur simulé (démonstration et E2E), jamais en production. */
  simulated: boolean;
  error?: string;
}

export interface GenerationState {
  id: string;
  missionId: string;
  status: GenerationStatus;
  /** Plafond de cette génération (relance : nouveau plafond). */
  capEur: number;
  spentEur: number;
  branch: string;
  modelVersion: number;
  previousModelVersion: number;
  /** Tours de correction déjà utilisés, par contrôle. */
  fixRounds: Record<string, number>;
  /** Des tâches ont été écrites depuis le dernier passage des contrôles. */
  checksDue: boolean;
  planSummary: string | null;
  estimateEur: number | null;
  errorCode: GenerationErrorCode | null;
  errorDetail: string | null;
  /**
   * Demande de correction du consultant (décision) encore à appliquer : posée à la demande, levée
   * quand la correction est commitée ou définitivement refusée. Une relance après une pause la
   * rejoue.
   */
  correctionId: string | null;
}

/** Résultat d'un appel IA pour la génération : coût estimé selon la tarification configurée. */
export interface AiCallResult<O> {
  output: O;
  costEur: number;
  callId: string | null;
  model: string;
}

export interface AiPort {
  run<I, O>(def: PipelineDef<I, O>, input: I): Promise<AiCallResult<O>>;
}

export type { StructuredRequest };

export interface CheckStepRequest {
  command: 'install' | 'typecheck' | 'lint' | 'test' | 'build';
}

/** Contrôles du catalogue fermé du runner qui ne demandent aucun service (WP-33). */
export const AVAILABLE_CHECKS: readonly CheckStepRequest['command'][] = [
  'install',
  'typecheck',
  'lint',
  'test',
  'build',
];

/** Le relecteur IA a rendu ses constats pour une révision. */
export interface ReviewRecord {
  revision: string;
  verdict: 'ok' | 'concerns' | 'blocking';
  summary: string;
  findings: ReviewFinding[];
  costEur: number;
  aiCallId: string | null;
}

/** Fichier de la différence d'une génération (relecture du consultant et relecture IA). */
export interface DiffFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  /** Différence unifiée du fichier (bornée) ; vide pour un binaire. */
  patch: string;
  truncated: boolean;
}

export interface CheckRunner {
  /** Vrai pour le vérificateur simulé : les rapports sont marqués. */
  readonly simulated?: boolean;
  run(input: { revision: string; archive: Uint8Array }): Promise<CheckReport>;
}

/** Persistance de la génération (base de données dans l'API, mémoire dans les tests). */
export interface GenerationStore {
  readonly state: GenerationState;
  readonly tasks: readonly GenerationTask[];
  /** Relectures IA déjà faites pour cette génération. */
  readonly reviews: readonly ReviewRecord[];
  /** Passages de contrôles déjà enregistrés pour cette génération : les tours continuent leur numérotation. */
  readonly checkRounds: number;
  patch(change: Partial<Omit<GenerationState, 'id' | 'missionId'>>): Promise<void>;
  /** Remplace le plan : crée les tâches d'écriture en attente. */
  setPlan(summary: string, tasks: PlanTask[], estimateEur: number | null): Promise<void>;
  saveTask(task: GenerationTask): Promise<void>;
  /** Ajoute une tâche de correction (`F01`…) et la renvoie. */
  addFixTask(title: string): Promise<GenerationTask>;
  recordCheck(round: number, report: CheckReport, revision: string): Promise<void>;
  recordReview(review: ReviewRecord): Promise<void>;
}
