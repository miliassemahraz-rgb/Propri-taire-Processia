import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@processia/config/env';
import { resolveDbUrls } from '@processia/db';
import { PgBoss, type SendOptions } from 'pg-boss';
import { ENV } from '../env.js';
import { generationJobExpirySeconds } from '../generation/timing.js';

/** Nom des files pg-boss (une par type de tâche, spécification 1.3 `JobsModule`). */
/** Expiration des jobs de génération et de paquet : au-delà, la ligne en cours est considérée abandonnée. */
export const APP_JOB_EXPIRY_SECONDS = 4 * 3600;

export const JOB_QUEUES = {
  ingestDocument: 'ingest.document',
  analysisExtraction: 'analysis.extraction',
  analysisGuided: 'analysis.guided',
  analysisFlow: 'analysis.flow',
  analysisDiagnostic: 'analysis.diagnostic',
  analysisOptimisations: 'analysis.optimisations',
  appPropose: 'app.propose',
  /** Production des maquettes interactives (WP-30). */
  appMockup: 'app.mockup',
  exportCreate: 'export.create',
  /** Génération du code d'une application (plan, écriture, contrôles) : WP-33. */
  appgenGenerate: 'appgen.generate',
  /** Construction et signature du paquet de l'application (WP-38). */
  appPackage: 'app.package',
  /** Tâches du runner (WP-32) : le producteur crée la file avec les mêmes options que le runner. */
  appgenRun: 'appgen.run',
} as const;
export type JobQueue = (typeof JOB_QUEUES)[keyof typeof JOB_QUEUES];

export type JobHandler = (data: unknown, jobId: string) => Promise<void>;

/** Schéma PostgreSQL de pg-boss (ADR 0016). */
export const PGBOSS_SCHEMA = 'pgboss';

/**
 * Producteur et consommateur pg-boss (ADR 0005 et 0016). Le démarrage est paresseux : le premier
 * `send` ou `startConsuming` crée le schéma `pgboss` et les files. Le processus HTTP ne fait que
 * produire ; seul le worker (`worker.ts`) appelle `startConsuming()`.
 */
@Injectable()
export class JobsService implements OnModuleDestroy {
  private readonly logger = new Logger(JobsService.name);
  private boss: PgBoss | undefined;
  private starting: Promise<PgBoss> | undefined;
  private readonly consumers = new Map<JobQueue, JobHandler>();

  constructor(@Inject(ENV) private readonly env: Env) {}

  /** Enregistre le traitement d'une file ; il ne démarre qu'avec `startConsuming()`. */
  addConsumer(queue: JobQueue, handler: JobHandler): void {
    this.consumers.set(queue, handler);
  }

  async send(queue: JobQueue, data: object, options: SendOptions = {}): Promise<string | null> {
    const boss = await this.ensureStarted();
    return boss.send(queue, data, options);
  }

  /** État et sortie d'une tâche (suivi du runner) ; `null` si elle n'existe plus. */
  async getJob(queue: JobQueue, id: string): Promise<{ state: string; output: unknown } | null> {
    const boss = await this.ensureStarted();
    const job = await boss.getJobById(queue, id);
    return job === null ? null : { state: job.state, output: job.output };
  }

  /** Démarre la consommation de toutes les files enregistrées (processus worker). */
  async startConsuming(): Promise<void> {
    const boss = await this.ensureStarted();
    for (const [queue, handler] of this.consumers) {
      await boss.work(queue, { pollingIntervalSeconds: 0.5 }, async (jobs) => {
        for (const job of jobs) await handler(job.data, job.id);
      });
    }
  }

  private ensureStarted(): Promise<PgBoss> {
    this.starting ??= this.start();
    return this.starting;
  }

  private async start(): Promise<PgBoss> {
    // Le schéma de pg-boss est créé et migré par le rôle propriétaire ; il ne contient aucune
    // donnée de mission (pas de RLS), les données utiles passent en identifiants.
    const urls = resolveDbUrls({
      NODE_ENV: this.env.NODE_ENV,
      DATABASE_URL: this.env.DATABASE_URL,
      DATABASE_OWNER_URL: this.env.DATABASE_OWNER_URL,
      DATABASE_APP_URL: this.env.DATABASE_APP_URL,
    });
    const boss = new PgBoss({ connectionString: urls.owner, schema: PGBOSS_SCHEMA, max: 4 });
    boss.on('error', (error: Error) => this.logger.error(error.message));
    await boss.start();
    for (const queue of Object.values(JOB_QUEUES)) {
      // Génération et exécution de code : jamais rejouées sans décision (reprise explicite).
      // L'agent s'arrête avant l'expiration (échéance du moteur) : voir `timing.ts`.
      await boss.createQueue(
        queue,
        queue === JOB_QUEUES.appgenGenerate
          ? { retryLimit: 0, expireInSeconds: generationJobExpirySeconds(this.env) }
          : queue === JOB_QUEUES.appgenRun || queue === JOB_QUEUES.appPackage
            ? { retryLimit: 0, expireInSeconds: APP_JOB_EXPIRY_SECONDS }
            : { retryLimit: 2, retryDelay: 5, retryBackoff: true },
      );
      if (queue === JOB_QUEUES.appgenGenerate) {
        // `createQueue` ne modifie pas une file existante : l'expiration suit la configuration.
        await boss.updateQueue(queue, { expireInSeconds: generationJobExpirySeconds(this.env) });
      }
    }
    this.boss = boss;
    return boss;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.boss !== undefined) await this.boss.stop({ graceful: true, timeout: 5000 });
  }
}
