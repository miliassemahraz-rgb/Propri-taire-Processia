/**
 * Contrats des optimisations du TO-BE (WP-22). Les optimisations elles-mêmes se lisent dans le
 * modèle partagé ; ces types décrivent le lancement de la proposition et la confirmation.
 */

/** Genre de l'exécution `analysis_runs` de la proposition d'optimisations. */
export const OPTIMISATION_RUN_KIND = 'optimisations' as const;

/** Échec ou écart d'un macroprocessus lors de la dernière exécution (code, motif). */
export interface OptimisationFailureDto {
  code: string;
  error: string;
}

export interface OptimisationsOverviewDto {
  /** Constats confirmés par le consultant : l'entrée de la proposition. */
  confirmedFindingCount: number;
  /** Constats confirmés qu'aucune optimisation ne traite encore. */
  untreatedFindingCount: number;
  /** Macroprocessus qui ont des constats à traiter : le périmètre de la prochaine proposition. */
  macroCount: number;
  optimisationCount: number;
  /** Décisions en vigueur du validateur (WP-23) : pour afficher les refus et ignorer les conflits des optimisations refusées. */
  validatorDecisions: {
    optimisationId: string;
    value: 'accepted' | 'rejected';
    cause: 'direct' | 'cascade';
  }[];
  /** Exécution en cours ou la plus récente. */
  lastRun: {
    runId: string;
    status: 'queued' | 'running' | 'succeeded' | 'failed';
    progress: number;
    resultVersion: number | null;
    failures: OptimisationFailureDto[];
  } | null;
}

export interface StartOptimisationsResult {
  runId: string;
}

export interface ConfirmOptimisationResult {
  version: number;
}
