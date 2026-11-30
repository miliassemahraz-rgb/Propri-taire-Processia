import 'reflect-metadata';
import { createServer } from 'node:http';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { loadEnv } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { EmailService } from './notifications/email.service.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { RetentionModule } from './retention/retention.module.js';
import { RetentionService } from './retention/retention.service.js';

/** Tâches de fond : envoi des courriels (avec reprise) et conservation. Sans serveur HTTP. */
@Module({
  imports: [
    DbModule,
    AuditModule,
    AuthModule,
    NotificationsModule,
    DocumentsModule,
    RetentionModule,
  ],
})
class WorkerModule {}

const EMAIL_INTERVAL_MS = 5_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  loadEnv();
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['log', 'warn', 'error'],
  });
  app.enableShutdownHooks();
  const logger = new Logger('Worker');
  const email = app.get(EmailService);
  const retention = app.get(RetentionService);

  const emailLoop = setInterval(() => {
    email.dispatchPending().catch((error: unknown) => {
      logger.error(`Envoi des courriels : ${error instanceof Error ? error.name : 'erreur'}`);
    });
  }, EMAIL_INTERVAL_MS);
  const retentionLoop = setInterval(() => {
    retention.runScheduled().catch((error: unknown) => {
      logger.error(`Conservation : ${error instanceof Error ? error.name : 'erreur'}`);
    });
  }, RETENTION_INTERVAL_MS);
  // Sonde de vivacité (compose, E2E) : ne renvoie aucune donnée.
  const probe = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  }).listen(loadEnv().WORKER_HEALTH_PORT, '0.0.0.0');
  logger.log('Worker démarré');

  const stop = (): void => {
    clearInterval(emailLoop);
    clearInterval(retentionLoop);
    probe.close();
    void app.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'Erreur de démarrage');
  process.exit(1);
});
