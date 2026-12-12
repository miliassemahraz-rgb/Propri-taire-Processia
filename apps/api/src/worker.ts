/**
 * Point d'entrée du worker : consomme les tâches pg-boss (extraction de documents, WP-11 ; les
 * pipelines d'analyse et les exports s'y ajouteront). Il partage les modules Nest de l'API, sans
 * écouter de port HTTP.
 */
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@processia/config/env';
import { createLogger } from '@processia/config/logger';
import { AppModule } from './app.module.js';
import { assertGenerationReady } from './generation/readiness.js';
import { generationSkeletonDir } from './generation/generation.service.js';
import { JobsService } from './jobs/jobs.service.js';
import { PinoNestLogger } from './logging/nest-logger.js';
import { NotificationsService } from './notifications/notifications.service.js';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger({ service: 'worker', level: env.LOG_LEVEL });
  // Échoue clairement si le squelette ou `git` manque (image du worker incomplète).
  await assertGenerationReady(generationSkeletonDir(env));
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: new PinoNestLogger(logger),
  });
  app.enableShutdownHooks();
  await app.get(JobsService).startConsuming();
  // Courriels de la boîte d'envoi (PO-19) : envoyés après la validation des transactions.
  app.get(NotificationsService).startDispatching();
  logger.info('Worker Processia démarré : tâches pg-boss en cours de consommation');
}

bootstrap().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name} : ${error.message.slice(0, 300)}` : error);
  process.exit(1);
});
