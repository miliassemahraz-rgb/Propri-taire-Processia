import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from '@processia/config/env';
import { createLogger } from '@processia/config/logger';
import {
  RUNNER_QUEUE,
  runnerReportKey,
  workspaceKeyPrefix,
  type RunnerChecksReport,
} from '@processia/contracts';
import { DockerDriver } from './docker/driver.js';
import { PGBOSS_SCHEMA, startRunnerQueue, type RunnerQueue } from './queue.js';
import { Runner } from './runner.js';
import { S3RunnerStorage } from './storage.js';
import { startFakeRegistry, TEST_PACKAGES, type FakeRegistry } from './testing/fake-registry.js';
import {
  bridgeGateway,
  checksTask,
  sampleArchive,
  testAllowlist,
  testConfig,
} from './testing/harness.js';

/**
 * File pg-boss `appgen.run` de bout en bout : une tâche déposée dans la file est exécutée par le
 * runner, l'archive vient de S3 (MinIO), le rapport y est écrit. Exige `pnpm services:up` et Docker.
 */

const env = loadEnv();
const connectionString = process.env.DATABASE_TEST_URL ?? env.DATABASE_URL;
let boss: PgBoss;
let queue: RunnerQueue;
let registry: FakeRegistry;
let storage: S3RunnerStorage;
const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
  credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
});

async function waitForJob(id: string): Promise<{ state: string; output: unknown }> {
  for (let i = 0; i < 240; i += 1) {
    const job = await boss.getJobById(RUNNER_QUEUE, id);
    if (job !== null && ['completed', 'failed', 'cancelled'].includes(job.state)) {
      return { state: job.state, output: job.output };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('La tâche du runner ne se termine pas.');
}

async function readReport(missionId: string, taskId: string): Promise<RunnerChecksReport> {
  const object = await s3.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET_ARTIFACTS,
      Key: runnerReportKey(missionId, taskId),
    }),
  );
  return JSON.parse((await object.Body?.transformToString()) ?? '{}') as RunnerChecksReport;
}

beforeAll(async () => {
  const gateway = await bridgeGateway();
  registry = await startFakeRegistry(TEST_PACKAGES, gateway);
  const config = testConfig({
    npmUpstream: `http://${gateway}:${registry.port}`,
    allowlistPath: await testAllowlist(),
  });
  storage = new S3RunnerStorage(env);
  const logger = createLogger({ service: 'runner-test', level: 'silent' });
  const runner = new Runner({ config, driver: new DockerDriver(config), storage, logger });
  queue = await startRunnerQueue({ connectionString, runner, concurrency: 1, logger });
  boss = new PgBoss({ connectionString, schema: PGBOSS_SCHEMA, max: 2 });
  await boss.start();
}, 60_000);

afterAll(async () => {
  await queue.stop();
  await boss.stop({ graceful: true, timeout: 5000 });
  await registry.stop();
});

describe('runner : file appgen.run', () => {
  it('exécute une tâche déposée dans la file : archive lue dans S3, rapport écrit dans S3', async () => {
    const task = checksTask('', [
      { command: 'install', reports: [] },
      { command: 'test', reports: ['reports/tests.json'] },
      { command: 'build', reports: [] },
    ]);
    const key = `${workspaceKeyPrefix(task.missionId)}${task.taskId}.tar.gz`;
    await storage.putObject(key, await readFile(await sampleArchive()), 'application/gzip');
    const id = await boss.send(RUNNER_QUEUE, { ...task, source: { kind: 's3', key } });
    expect(id).not.toBeNull();
    const job = await waitForJob(id ?? '');
    expect(job.state).toBe('completed');
    expect(job.output).toEqual({
      status: 'passed',
      reportKey: runnerReportKey(task.missionId, task.taskId),
    });
    const report = await readReport(task.missionId, task.taskId);
    expect(report.status).toBe('passed');
    expect(report.steps.map((step) => step.status)).toEqual(['passed', 'passed', 'passed']);
  }, 240_000);

  it('refuse une archive d’une autre mission (cloisonnement) sans rien exécuter', async () => {
    const task = checksTask('', [{ command: 'install', reports: [] }]);
    const other = randomUUID();
    const key = `${workspaceKeyPrefix(other)}${task.taskId}.tar.gz`;
    await storage.putObject(key, await readFile(await sampleArchive()), 'application/gzip');
    const id = await boss.send(RUNNER_QUEUE, { ...task, source: { kind: 's3', key } });
    const job = await waitForJob(id ?? '');
    expect(job.state).toBe('completed');
    const report = await readReport(task.missionId, task.taskId);
    expect(report.status).toBe('refused');
    expect(report.refusals[0]?.code).toBe('SOURCE_REFUSED');
    expect(report.steps.every((step) => step.status === 'skipped')).toBe(true);
  }, 120_000);

  it('une tâche invalide échoue sans être rejouée et sans rien exécuter', async () => {
    const id = await boss.send(RUNNER_QUEUE, { kind: 'checks', steps: [{ command: 'rm -rf /' }] });
    const job = await waitForJob(id ?? '');
    expect(job.state).toBe('failed');
    expect(JSON.stringify(job.output)).toContain('invalide');
    expect(JSON.stringify(job.output)).not.toContain('rm -rf');
  }, 60_000);
});
