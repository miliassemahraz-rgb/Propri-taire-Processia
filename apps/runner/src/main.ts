import { loadEnv } from '@processia/config/env';
import { createLogger } from '@processia/config/logger';
import { runnerConfigFromEnv } from './config.js';
import { createDriver } from './kubernetes.js';
import { ownerConnectionString, startRunnerQueue } from './queue.js';
import { Runner } from './runner.js';
import { S3RunnerStorage } from './storage.js';

const env = loadEnv();
const logger = createLogger({ service: 'runner', level: env.LOG_LEVEL });
const config = runnerConfigFromEnv(env);
const driver = createDriver(config);
await driver.ensureImage(config.image);
const runner = new Runner({ config, driver, storage: new S3RunnerStorage(env), logger });

// Ressources de tâches interrompues par un arrêt brutal du runner.
const swept = await driver.sweep(2 * 60 * 60 * 1000);
if (swept > 0) logger.warn({ swept }, 'Ressources de tâches abandonnées supprimées');

const queue = await startRunnerQueue({
  connectionString: ownerConnectionString(env),
  runner,
  concurrency: config.concurrency,
  logger,
});
const reaper = setInterval(() => {
  runner.reapExpiredEnvironments().catch((error: unknown) => {
    logger.error(
      { error: error instanceof Error ? error.name : 'erreur' },
      'Balayage des recettes',
    );
  });
}, 60_000);
logger.info({ driver: driver.name, concurrency: config.concurrency }, 'Runner Processia démarré');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(reaper);
    void queue.stop().finally(() => process.exit(0));
  });
}
