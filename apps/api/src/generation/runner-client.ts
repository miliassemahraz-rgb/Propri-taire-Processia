import { randomUUID } from 'node:crypto';
import {
  buildChecksTask,
  summariseRunnerReport,
  type CheckReport,
  type CheckRunner,
  type ChecksTaskOptions,
} from '@processia/appgen';
import { RUNNER_QUEUE, runnerChecksReportSchema, workspaceKeyPrefix } from '@processia/contracts';
import { JOB_QUEUES, type JobsService } from '../jobs/jobs.service.js';
import type { StorageService } from '../storage/storage.service.js';

const POLL_MS = 2_000;

/**
 * Envoie les contrôles au runner par la file `appgen.run` (ADR 0042) : archive de la révision sous
 * `workspaces/<mission>/`, `retryLimit: 0`, lecture du rapport dans S3. Aucun code du projet ne
 * s'exécute dans l'API ni dans le worker.
 */
export class QueueCheckRunner implements CheckRunner {
  constructor(
    private readonly missionId: string,
    private readonly jobs: JobsService,
    private readonly storage: StorageService,
    private readonly waitSeconds: number,
    private readonly options: ChecksTaskOptions = {},
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async run(input: { revision: string; archive: Uint8Array }): Promise<CheckReport> {
    const taskId = randomUUID();
    const sourceKey = `${workspaceKeyPrefix(this.missionId)}${taskId}.tar.gz`;
    await this.storage.putArtifact(sourceKey, input.archive, 'application/gzip');
    try {
      const task = buildChecksTask({
        missionId: this.missionId,
        taskId,
        revision: input.revision,
        sourceKey,
        options: this.options,
      });
      const jobId = await this.jobs.send(JOB_QUEUES.appgenRun, task, { retryLimit: 0 });
      if (jobId === null) return this.failure('enqueue');
      const deadline = Date.now() + this.waitSeconds * 1000;
      for (;;) {
        const job = await this.jobs.getJob(JOB_QUEUES.appgenRun, jobId);
        if (job !== null && job.state === 'completed') {
          const output = job.output as { reportKey?: string } | null;
          if (output?.reportKey === undefined) return this.failure('no-report');
          const raw = await this.storage.getArtifactOrNull(output.reportKey);
          if (raw === null) return this.failure('report-missing');
          const parsed = runnerChecksReportSchema.safeParse(JSON.parse(raw.toString('utf8')));
          if (!parsed.success) return this.failure('report-invalid');
          return summariseRunnerReport(parsed.data, output.reportKey);
        }
        if (job === null || ['failed', 'cancelled'].includes(job.state)) {
          return this.failure(job === null ? 'job-lost' : job.state);
        }
        if (Date.now() > deadline) return this.failure('wait-timeout');
        await this.sleep(POLL_MS);
      }
    } finally {
      await this.storage.deleteArtifact(sourceKey).catch(() => undefined);
    }
  }

  private failure(reason: string): CheckReport {
    return {
      status: 'error',
      steps: [],
      refusals: [],
      reportKey: null,
      simulated: false,
      error: reason,
    };
  }
}

export { RUNNER_QUEUE };
