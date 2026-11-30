import type { Env } from '@processia/config/env';
import { RUNNER_QUEUE, runnerReportKey } from '@processia/contracts';
import { resolveDbUrls } from '@processia/db';
import { PgBoss } from 'pg-boss';
import type { Logger } from '@processia/config/logger';
import type { Runner } from './runner.js';

/** Schéma PostgreSQL de pg-boss, partagé avec l'API et le worker (ADR 0016). */
export const PGBOSS_SCHEMA = 'pgboss';

/** Connexion du rôle propriétaire (même règle que l'API : ADR 0016). */
export function ownerConnectionString(env: Env): string {
  return resolveDbUrls({
    NODE_ENV: env.NODE_ENV,
    DATABASE_URL: env.DATABASE_URL,
    DATABASE_OWNER_URL: env.DATABASE_OWNER_URL,
    DATABASE_APP_URL: env.DATABASE_APP_URL,
  }).owner;
}

export interface RunnerQueue {
  stop(): Promise<void>;
}

/** Résultat stocké dans la sortie du job pg-boss (`output`) : le rapport complet est dans S3. */
export interface RunnerJobOutput {
  status: string;
  reportKey: string;
}

/**
 * Consomme la file `appgen.run`. Aucune nouvelle tentative automatique (`retryLimit: 0`) : une
 * exécution de code n'est jamais rejouée sans décision de l'appelant. Le runner n'écoute aucun port.
 */
export async function startRunnerQueue(options: {
  /** Connexion du propriétaire du schéma `pgboss` (voir `ownerConnectionString`). */
  connectionString: string;
  runner: Runner;
  concurrency: number;
  logger: Logger;
  /** Délai d'expiration d'un job, au-delà de la durée maximale d'une tâche. */
  expireInSeconds?: number;
}): Promise<RunnerQueue> {
  const { runner, logger } = options;
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: PGBOSS_SCHEMA,
    max: 4,
  });
  boss.on('error', (error: Error) => logger.error({ error: error.name }, 'Erreur pg-boss'));
  await boss.start();
  await boss.createQueue(RUNNER_QUEUE, {
    retryLimit: 0,
    expireInSeconds: options.expireInSeconds ?? 4 * 3600,
  });
  await boss.work(
    RUNNER_QUEUE,
    { pollingIntervalSeconds: 1, batchSize: 1, localConcurrency: options.concurrency },
    async (jobs): Promise<RunnerJobOutput> => {
      // `batchSize: 1` : une seule tâche à la fois par consommateur.
      const [job] = jobs;
      if (job === undefined) throw new Error('Aucune tâche reçue.');
      const report = await runner.handle(job.data);
      return { status: report.status, reportKey: runnerReportKey(report.missionId, report.taskId) };
    },
  );
  return {
    stop: () => boss.stop({ graceful: true, timeout: 10_000 }),
  };
}
