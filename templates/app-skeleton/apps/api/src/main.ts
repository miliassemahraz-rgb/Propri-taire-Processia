import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { bootstrap } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { DbService } from './db/db.service.js';
import { configureApp } from './security.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const app = await NestFactory.create(AppModule, { logger: ['log', 'warn', 'error'] });
  configureApp(app, env.AUTH_RATE_LIMIT_PER_MINUTE);
  const result = await bootstrap(app.get(DbService).pool);
  const logger = new Logger('Bootstrap');
  if (result.migrations.length > 0)
    logger.log(`Migrations appliquées : ${result.migrations.join(', ')}`);
  if (result.adminCreated) logger.log('Premier administrateur créé');
  app.enableShutdownHooks();
  await app.listen(env.API_PORT, '0.0.0.0');
  logger.log(`API démarrée sur le port ${env.API_PORT} (version ${env.APP_VERSION})`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'Erreur de démarrage');
  process.exit(1);
});
