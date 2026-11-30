import { fileURLToPath } from 'node:url';
import type { Env } from '@processia/config/env';
import type { RunnerCommand, RunnerLimits } from '@processia/contracts';

/** Limites effectivement appliquées à une tâche. */
export interface EffectiveLimits {
  memoryMb: number;
  cpus: number;
  pids: number;
  diskMb: number;
  taskTimeoutSeconds: number;
}

/** Valeurs par défaut et plafonds (PO-360). Une tâche peut demander moins ou plus, jamais plus que le plafond. */
export const DEFAULT_LIMITS: EffectiveLimits = {
  memoryMb: 3072,
  cpus: 2,
  pids: 512,
  diskMb: 2048,
  taskTimeoutSeconds: 1800,
};
export const MAX_LIMITS: EffectiveLimits = {
  memoryMb: 8192,
  cpus: 4,
  pids: 2048,
  diskMb: 8192,
  taskTimeoutSeconds: 3600,
};

/** Durée maximale par défaut d'une étape, en secondes. */
export const STEP_TIMEOUT_SECONDS: Record<RunnerCommand, number> = {
  install: 600,
  typecheck: 300,
  lint: 300,
  test: 600,
  build: 900,
  e2e: 900,
  a11y: 600,
  script: 300,
};

/** Taille maximale d'une archive d'espace de travail (compressée). */
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;

export interface RunnerConfig {
  driver: 'docker' | 'kubernetes';
  image: string;
  /** Préfixe des ressources (conteneurs, réseaux, projets). */
  prefix: string;
  npmUpstream: string;
  allowlistPath: string;
  concurrency: number;
  allowLocalSources: boolean;
  postgresImage: string;
  minioImage: string;
  gatewayImage: string;
  /** Image du miroir npm (Node, comme l'image de passerelle). */
  mirrorImage: string;
  recetteImagePrefixes: string[];
  recettePortMin: number;
  recettePortMax: number;
  recetteTtlSeconds: number;
}

/** Chemin de la liste blanche livrée avec le runner. */
export const DEFAULT_ALLOWLIST_PATH = fileURLToPath(
  new URL('../allowlist/dependencies.json', import.meta.url),
);

export function runnerConfigFromEnv(env: Env): RunnerConfig {
  return {
    driver: env.RUNNER_DRIVER,
    image: env.RUNNER_IMAGE,
    prefix: env.RUNNER_RESOURCE_PREFIX,
    npmUpstream: env.RUNNER_NPM_UPSTREAM,
    allowlistPath: env.RUNNER_ALLOWLIST_PATH ?? DEFAULT_ALLOWLIST_PATH,
    concurrency: env.RUNNER_CONCURRENCY,
    allowLocalSources: env.RUNNER_ALLOW_LOCAL_SOURCES,
    postgresImage: env.RUNNER_POSTGRES_IMAGE,
    minioImage: env.RUNNER_MINIO_IMAGE,
    gatewayImage: env.RUNNER_GATEWAY_IMAGE,
    mirrorImage: env.RUNNER_GATEWAY_IMAGE,
    recetteImagePrefixes: env.RUNNER_RECETTE_IMAGE_PREFIXES.split(',')
      .map((prefix) => prefix.trim())
      .filter((prefix) => prefix.length > 0),
    recettePortMin: env.RUNNER_RECETTE_PORT_MIN,
    recettePortMax: env.RUNNER_RECETTE_PORT_MAX,
    recetteTtlSeconds: env.RUNNER_RECETTE_TTL_SECONDS,
  };
}

/** Limites demandées, complétées par les défauts puis plafonnées. */
export function resolveLimits(requested: RunnerLimits | undefined): EffectiveLimits {
  const pick = (value: number | undefined, fallback: number, max: number): number =>
    Math.min(value ?? fallback, max);
  return {
    memoryMb: pick(requested?.memoryMb, DEFAULT_LIMITS.memoryMb, MAX_LIMITS.memoryMb),
    cpus: pick(requested?.cpus, DEFAULT_LIMITS.cpus, MAX_LIMITS.cpus),
    pids: pick(requested?.pids, DEFAULT_LIMITS.pids, MAX_LIMITS.pids),
    diskMb: pick(requested?.diskMb, DEFAULT_LIMITS.diskMb, MAX_LIMITS.diskMb),
    taskTimeoutSeconds: pick(
      requested?.taskTimeoutSeconds,
      DEFAULT_LIMITS.taskTimeoutSeconds,
      MAX_LIMITS.taskTimeoutSeconds,
    ),
  };
}
