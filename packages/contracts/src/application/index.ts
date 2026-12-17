import { z } from 'zod';
import type { AppChangeSet, AppModel, AppModelDiff } from '@processia/model';
import type { RunStatus } from '../sources/index.js';

/** Contrats de la conception de l'application (WP-29, spécification increment-2 4.1). */

/** Genre de l'exécution `analysis_runs` de la proposition du modèle de l'application. */
export const APP_PROPOSE_RUN_KIND = 'app_propose' as const;

/** Longueur maximale d'une consigne de dialogue. */
export const MAX_APP_INSTRUCTION_LENGTH = 1_500;

/** Constat de cohérence du modèle de l'application (`checkAppCoherence`). */
export interface AppIssueDto {
  code: string;
  severity: 'error' | 'warning';
  elementId: string;
  path?: string;
  message: string;
  relatedIds?: string[];
}

/** Élément du TO-BE auquel se rattache un élément de l'application (`fromIds`). */
export interface AppToBeRefDto {
  code: string;
  label: string;
  kind: string;
}

export interface AppRunDto {
  runId: string;
  status: RunStatus;
  progress: number;
  resultVersion: number | null;
  /** Éléments écartés de la proposition (invalides ou référençant un élément écarté). */
  skipped: { tmpId: string; kind: string; label: string; reason: string }[];
  /** Message d'échec (code), le cas échéant. */
  error: string | null;
}

export interface AppDesignDto {
  /** Version de tête du modèle de l'application ; 0 s'il n'existe pas encore. */
  headVersion: number;
  /** Version du TO-BE à laquelle le modèle se rapporte, et version actuelle du TO-BE. */
  toBeVersion: number;
  currentToBeVersion: number;
  /** Périmètre proposé à `app.propose` (codes de macroprocessus ou de processus). */
  scope: string[];
  model: AppModel | null;
  /** Constats de cohérence, erreurs d'abord. */
  issues: AppIssueDto[];
  /** Éléments du TO-BE cités par les `fromIds` du modèle, par identifiant. */
  toBeRefs: Record<string, AppToBeRefDto>;
  rejectedCount: number;
  lastRun: AppRunDto | null;
}

export interface StartAppProposalResult {
  runId: string;
}

export const appCorrectionSchema = z
  .object({
    label: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(5_000).optional(),
  })
  .strict();
export type AppCorrection = z.infer<typeof appCorrectionSchema>;

/** Décision du consultant sur un élément `hypothesis` : confirmer, corriger ou rejeter. */
export const appDecisionSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('accept') }),
  z.object({ decision: z.literal('correct'), correction: appCorrectionSchema }),
  z.object({ decision: z.literal('reject'), reason: z.string().trim().max(1_000).optional() }),
]);
export type AppDecisionRequest = z.infer<typeof appDecisionSchema>;

export interface AppDecisionResult {
  version: number;
  outcome: 'confirmed' | 'rejected';
  /** Éléments rejetés (l'élément visé et ceux qui ne lui survivent pas). */
  rejectedIds: string[];
}

/** Annonce d'un rejet : les éléments rejetés avec l'élément visé, ou ce qui le bloque. */
export interface AppCascadeDto {
  elementId: string;
  /** Éléments rejetés en cascade (hors l'élément visé). */
  cascade: { id: string; code: string; label: string; kind: string }[];
  /** Éléments déjà décidés qui le référencent : le rejet est impossible tant qu'ils existent. */
  blockedBy: { id: string; code: string; label: string; kind: string }[];
}

export interface AppVersionDto {
  version: number;
  parentVersion: number | null;
  cause: string;
  summary: string | null;
  authorId: string | null;
  createdAt: string;
}

export const appRollbackSchema = z.object({ toVersion: z.number().int().positive() });
export type AppRollbackRequest = z.infer<typeof appRollbackSchema>;

export interface AppRollbackResult {
  version: number;
}

// ------------------------------------------------------------------ dialogue

export const sendAppMessageSchema = z.object({
  text: z.string().trim().min(1).max(MAX_APP_INSTRUCTION_LENGTH),
});
export type SendAppMessageRequest = z.infer<typeof sendAppMessageSchema>;

export const APP_PROPOSAL_STATUSES = ['pending', 'applied', 'discarded', 'stale'] as const;
export type AppProposalStatus = (typeof APP_PROPOSAL_STATUSES)[number];

export interface AppProposalDto {
  id: string;
  baseVersion: number;
  instruction: string;
  changeSet: AppChangeSet;
  explanation: string | null;
  /** Aperçu : ce qui change si la proposition est appliquée. */
  diff: AppModelDiff | null;
  /** Constats de cohérence créés par la modification. */
  warnings: AppIssueDto[];
  status: AppProposalStatus;
  createdBy: string | null;
  appliedVersion: number | null;
  createdAt: string;
  /** Version de tête sur laquelle l'aperçu a été recalculé, sinon nul. */
  adaptedToVersion: number | null;
}

export interface AppDialogueMessageDto {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  authorId: string | null;
  proposalId: string | null;
  createdAt: string;
}

export interface AppDialogueDto {
  messages: AppDialogueMessageDto[];
  proposals: AppProposalDto[];
}

export interface SendAppMessageResult {
  messages: AppDialogueMessageDto[];
  proposal: AppProposalDto | null;
}

export interface ApplyAppProposalResult {
  version: number;
  proposal: AppProposalDto;
}

// ------------------------------------------------------------------ maquettes (WP-30)

/** Genre de l'exécution `analysis_runs` de la production des maquettes. */
export const APP_MOCKUP_RUN_KIND = 'app_mockup' as const;

/** `ready` : maquette à jour ; `outdated` : l'écran a changé depuis sa maquette ; `missing` : jamais produite. */
/** `error` : la dernière production a écarté l'écran (document non sûr) ; à régénérer. */
export type MockupState = 'ready' | 'outdated' | 'missing' | 'error';

export interface MockupScreenDto {
  screenId: string;
  code: string;
  label: string;
  type: string;
  /** Libellés des rôles de l'écran. */
  roles: string[];
  /** Codes du TO-BE dont l'écran découle (processus P03, tâches...). */
  fromCodes: string[];
  state: MockupState;
}

export interface MockupsOverviewDto {
  /** Version de tête du modèle de l'application (0 : pas de modèle). */
  headVersion: number;
  screens: MockupScreenDto[];
  /** Dernière production (`app_mockup`). */
  lastRun: AppRunDto | null;
  /** Soumission de la conception : la plus récente, ou `null`. */
  submission: { id: string; round: number; status: string; modelVersion: number } | null;
  /** La conception a été validée par le client : la génération est ouverte. */
  validated: boolean;
}

export interface StartMockupsResult {
  runId: string;
}
