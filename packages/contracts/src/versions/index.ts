import type { MigrationIssue, MigrationMap, VersionDecision } from '@processia/model';
import { z } from 'zod';
import type { AppPackageDto } from '../package/index.js';

/** Versions de l'application, correspondance d'états et plan de migration (WP-39, ADR 0056). */

export const VERSION_PLAN_STATUSES = ['draft', 'validated'] as const;
export type VersionPlanStatusDto = (typeof VERSION_PLAN_STATUSES)[number];

/** Résultat du test du script sur une copie (tables d'essai, deux passes) : jamais de contenu. */
export interface VersionPlanTestDto {
  ok: boolean;
  passes: number;
  rows: number;
  at: string;
  /** Code stable de l'échec, `null` si le test a réussi. */
  errorCode:
    'SCRIPT_FAILED' | 'STATE_MISMATCH' | 'NOT_IDEMPOTENT' | 'PARALLEL_UNSAFE_SCHEMA' | null;
  /** Les migrations de schéma de N+1 n'enlèvent ni ne renomment rien (condition du mode parallèle). */
  parallelSafe: boolean;
}

export interface VersionPlanDto {
  id: string;
  /** Paquet de la version N (point de départ des dossiers en cours). */
  fromPackageId: string;
  fromVersion: string;
  fromModelVersion: number;
  toModelVersion: number;
  status: VersionPlanStatusDto;
  revision: number;
  /** Une autre révision (ou un autre modèle) est approuvée depuis la lecture des tables : à rafraîchir. */
  stale: boolean;
  /** Révision approuvée du code N+1 dont les tables ont été lues. */
  targetRevision: string;
  /** `parallel` dès qu'un circuit finit sur l'ancienne version. */
  mode: 'migration' | 'parallel';
  map: MigrationMap;
  issues: MigrationIssue[];
  /** Tables du code généré proposées au consultant (nom et colonnes). */
  tables: { name: string; columns: string[] }[];
  script: string | null;
  scriptSha256: string | null;
  test: VersionPlanTestDto | null;
  updatedAt: string;
  validatedAt: string | null;
}

export interface VersionsOverviewDto {
  signingConfigured: boolean;
  packages: AppPackageDto[];
  /** Paquet de la version N prêt le plus récent d'un modèle inférieur à la cible. */
  baseline: { packageId: string; version: string; modelVersion: number } | null;
  /** Version du modèle de la dernière génération approuvée (cible N+1). */
  targetModelVersion: number | null;
  /** Un plan est nécessaire pour construire le paquet cible. */
  planRequired: boolean;
  plan: VersionPlanDto | null;
}

const key = z.string().regex(/^[a-z][a-z0-9_]*$/);
const identifier = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);

export const EditVersionPlanSchema = z.strictObject({
  /** Révision lue : refus `409 REVISION_CONFLICT` si le plan a changé entre-temps. */
  revision: z.number().int().positive(),
  workflows: z
    .array(
      z.strictObject({
        workflowId: z.string().min(1),
        decision: z.enum(['migrate', 'finish_old']),
        table: identifier.nullable(),
        stateColumn: identifier.optional(),
        states: z.array(z.strictObject({ from: key, to: key.nullable() })),
      }),
    )
    .max(200),
  fields: z
    .array(
      z.strictObject({
        entityKey: key,
        table: identifier.nullable(),
        from: key,
        to: key,
      }),
    )
    .max(500),
});
export type EditVersionPlanDto = z.infer<typeof EditVersionPlanSchema>;

export const VERSION_ERROR_REASONS = [
  'NO_BASELINE',
  'NO_TARGET',
  'PLAN_EXISTS',
  'PLAN_NOT_FOUND',
  'REVISION_CONFLICT',
  'PLAN_INVALID',
  'PLAN_STALE',
  'SCRIPT_TEST_FAILED',
  'VERSION_PLAN_REQUIRED',
  'PARALLEL_UNSAFE_SCHEMA',
] as const;
export type VersionErrorReasonDto = (typeof VERSION_ERROR_REASONS)[number];

export type { VersionDecision };
