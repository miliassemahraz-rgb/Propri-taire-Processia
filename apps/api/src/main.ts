import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { loadEnv } from '@processia/config/env';
import { createLogger } from '@processia/config/logger';
import { AppModule } from './app.module.js';
import { PinoNestLogger } from './logging/nest-logger.js';
import { configureApp } from './security.js';

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger({ service: 'api', level: env.LOG_LEVEL });
  const app = await NestFactory.create(AppModule, { logger: new PinoNestLogger(logger) });
  configureApp(app, logger);
  app.enableShutdownHooks();
  await app.listen(env.API_PORT, '0.0.0.0');
  logger.info({ port: env.API_PORT }, 'API Processia à l’écoute');
}

bootstrap().catch((error: unknown) => {
  // Le journal n'est peut-être pas encore créé : sortie minimale, sans le contenu de l'erreur.
  console.error(error instanceof Error ? `${error.name} : ${error.message.slice(0, 300)}` : error);
  process.exit(1);
});
