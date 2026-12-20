import type { RecetteScenarioDef } from '@processia/model';
import { z } from 'zod';
import type { RecetteBlockerDto } from '../generation/index.js';

/** Recette de l'application générée (WP-37, spécification increment-2 4.3, ADR 0053). */

export const RECETTE_SCENARIO_STATUSES = [
  'todo',
  'passed',
  'failed',
  'blocked',
  'accepted_with_reserve',
] as const;
export type RecetteScenarioStatusDto = (typeof RECETTE_SCENARIO_STATUSES)[number];

export const RECETTE_STATUSES = ['open', 'closed', 'superseded'] as const;
export type RecetteStatusDto = (typeof RECETTE_STATUSES)[number];

export const RECETTE_CORRECTION_STATUSES = [
  'open',
  'in_progress',
  'resolved',
  'dismissed',
] as const;
export type RecetteCorrectionStatusDto = (typeof RECETTE_CORRECTION_STATUSES)[number];

/** Pourquoi une nouvelle version de recette ne peut pas être créée maintenant. */
export const RECETTE_CREATE_BLOCKERS = [
  'NO_GENERATION',
  'NOT_COMPLETED',
  'NOT_REVIEWED',
  'NOT_APPROVED',
  'ALREADY_OPEN',
  'UP_TO_DATE',
] as const;
export type RecetteCreateBlockerDto = (typeof RECETTE_CREATE_BLOCKERS)[number];

export interface RecetteAccountDto {
  roleCode: string;
  roleLabel: string;
  email: string;
  /** Mot de passe fictif de l'environnement de recette (dérivé, jamais un secret réel). */
  password: string;
  external: boolean;
  authentication: 'password_totp' | 'password';
  administrator: boolean;
}

export interface RecetteScenarioDto {
  id: string;
  seq: number;
  scenarioId: string;
  kind: 'path' | 'exception';
  definition: RecetteScenarioDef;
  status: RecetteScenarioStatusDto;
  comment: string | null;
  decidedAt: string | null;
  /** État du même scénario à la version précédente (rejeu après correction). */
  previousStatus: RecetteScenarioStatusDto | null;
  correctionId: string | null;
}

export interface RecetteCorrectionDto {
  id: string;
  scenarioId: string;
  scenarioTitle: string;
  message: string;
  status: RecetteCorrectionStatusDto;
  createdAt: string;
  handledAt: string | null;
  /** Numéro de la version de recette qui a repris le scénario après la correction. */
  resolvedInVersion: number | null;
}

export interface RecetteDatasetDto {
  entityKey: string;
  entityLabel: string;
  fields: { key: string; label: string }[];
  records: { label: string; values: Record<string, string | number | boolean> }[];
}

export interface RecetteCountsDto {
  total: number;
  todo: number;
  passed: number;
  failed: number;
  blocked: number;
  acceptedWithReserve: number;
}

export interface RecetteVersionDto {
  id: string;
  version: number;
  revision: string;
  modelVersion: number;
  status: RecetteStatusDto;
  envStatus: 'simulated' | 'unavailable' | 'stopped';
  createdAt: string;
  closedAt: string | null;
  closureComment: string | null;
  counts: RecetteCountsDto;
}

export interface RecetteDetailDto extends RecetteVersionDto {
  accounts: RecetteAccountDto[];
  scenarios: RecetteScenarioDto[];
  datasets: RecetteDatasetDto[];
  corrections: RecetteCorrectionDto[];
  /** Scénarios stockés dont la définition est illisible : écartés de la liste, signalés ici. */
  invalidScenarios: number;
}

export interface RecetteOverviewDto {
  /** Génération recettée : la plus récente ; `null` si aucune. */
  generationId: string | null;
  gate: { allowed: boolean; reason: RecetteBlockerDto | null; revision: string | null };
  canCreate: boolean;
  createBlocker: RecetteCreateBlockerDto | null;
  /** Une correction de recette est en cours de traitement (génération active). */
  correctionRunning: boolean;
  versions: RecetteVersionDto[];
  /** Version affichée : l'ouverte, sinon la dernière. */
  current: RecetteDetailDto | null;
}

export const recordScenarioResultSchema = z
  .object({
    status: z.enum(RECETTE_SCENARIO_STATUSES),
    comment: z.string().trim().max(2_000).optional(),
  })
  .refine(
    (v) =>
      !['failed', 'blocked', 'accepted_with_reserve'].includes(v.status) ||
      (v.comment ?? '').length > 0,
    {
      message: 'Un commentaire est exigé pour un échec, un blocage ou une réserve.',
      path: ['comment'],
    },
  );
export type RecordScenarioResultRequest = z.infer<typeof recordScenarioResultSchema>;

export const handleCorrectionsSchema = z.object({
  /** Consigne ajoutée par le consultant aux constats de la recette. */
  message: z.string().trim().max(1_000).optional(),
  capEur: z.number().positive().max(1000).optional(),
});
export type HandleCorrectionsRequest = z.infer<typeof handleCorrectionsSchema>;

export const closeRecetteSchema = z.object({
  comment: z.string().trim().max(2_000).optional(),
});
export type CloseRecetteRequest = z.infer<typeof closeRecetteSchema>;
