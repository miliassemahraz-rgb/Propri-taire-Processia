import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type { GenerationDetailDto, GenerationDto } from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';
import { startNpmPassthrough, type NpmPassthrough } from '../testing/npm-passthrough.js';
import { seedAppModelForGeneration } from '../testing/seed-app-model.js';

// Intégration WP-33 avec le vrai runner (WP-32) : exige `pnpm services:up`, Docker, l'image
// `processia-runner-build:1`, `pnpm --filter @processia/runner build` et un accès à
// registry.npmjs.org depuis l'hôte (les conteneurs passent par un registre passe-plat de l'hôte).
// Désactivé par défaut (`APPGEN_RUNNER_INT=1` pour l'exécuter) : le runner refuse aujourd'hui le
// squelette (`DEPENDENCY_NOT_ALLOWED` : `eslint-plugin-security`, présent dans l'allowlist du
// squelette mais pas dans celle du runner) ; voir docs/wp/WP-33.md, rubrique « Écarts ».
// Une génération du pilote avec le fournisseur factice : le code du squelette modifié s'installe,
// compile, passe lint, tests et build dans le bac à sable ; le défaut du pilote échoue d'abord au
// typecheck et `code.fix` le corrige en un tour.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}/application/generations`;
const RUNNER_MAIN = fileURLToPath(new URL('../../../runner/dist/main.js', import.meta.url));
const run = promisify(execFile);

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultant: TestClient;
let registry: NpmPassthrough;
let runner: ChildProcess;

async function bridgeGateway(): Promise<string> {
  const { stdout } = await run('docker', [
    'network',
    'inspect',
    'bridge',
    '--format',
    '{{(index .IPAM.Config 0).Gateway}}',
  ]);
  return stdout.trim();
}

describe.skipIf(process.env['APPGEN_RUNNER_INT'] !== '1')(
  'génération du pilote dans le runner (WP-33)',
  () => {
    beforeAll(async () => {
      await resetTestDatabase(urls);
      await seedDevelopment(urls.admin);
      admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
      await seedAppModelForGeneration(admin, MISSION);
      registry = await startNpmPassthrough();
      const gateway = await bridgeGateway();
      runner = spawn('node', [RUNNER_MAIN], {
        env: {
          ...process.env,
          DATABASE_OWNER_URL: urls.owner,
          DATABASE_APP_URL: urls.app,
          RUNNER_RESOURCE_PREFIX: 'appgen-test-',
          RUNNER_NPM_UPSTREAM: `http://${gateway}:${String(registry.port)}`,
          RUNNER_CONCURRENCY: '1',
          LOG_LEVEL: 'info',
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await new Promise<void>((resolve, reject) => {
        runner.once('exit', (code) => reject(new Error(`Runner arrêté (${String(code)}).`)));
        runner.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('démarré')) resolve();
        });
      });
      const env = loadEnv({
        ...process.env,
        DATABASE_APP_URL: urls.app,
        DATABASE_OWNER_URL: urls.owner,
        AI_PROVIDER_OVERRIDE: 'fake',
        APPGEN_CHECKS: 'runner',
      });
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(ENV)
        .useValue(env)
        .overrideProvider(RATE_LIMIT_OPTIONS)
        .useValue({ limit: 10_000, windowMs: 60_000 })
        .compile();
      app = moduleRef.createNestApplication();
      await app.listen(0, '127.0.0.1');
      baseUrl = await app.getUrl();
      await app.get(StorageService).deleteArtifact(`workspaces/${MISSION}/repo.bundle`);
      await app.get(JobsService).startConsuming();
      consultant = await new TestClient(() => baseUrl).signIn('consultante1@processia.local');
    }, 120_000);

    afterAll(async () => {
      runner.removeAllListeners('exit');
      runner.kill('SIGTERM');
      await app.close();
      await registry.stop();
      await admin.end();
    });

    async function waitFor(id: string, statuses: string[]): Promise<GenerationDetailDto> {
      for (let i = 0; i < 4000; i += 1) {
        const res = await consultant.call('GET', `${base}/${id}`);
        const generation = res.body as GenerationDetailDto;
        if (res.status === 200 && statuses.includes(generation.status)) return generation;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`Génération ${id} : état attendu ${statuses.join('|')} non atteint.`);
    }

    it('le code généré s’installe, compile et passe les contrôles ; le défaut est corrigé en un tour', async () => {
      const started = await consultant.call('POST', base, {});
      const generation = started.body as GenerationDto;
      await waitFor(generation.id, ['plan_ready']);
      await consultant.call('POST', `${base}/${generation.id}/approve`, {});
      const done = await waitFor(generation.id, ['completed', 'failed', 'paused_budget']);
      expect(done.status, done.errorCode ?? '').toBe('completed');
      expect(done.checks.length).toBe(2);
      expect(done.checks[0]?.status).toBe('failed');
      expect(done.checks[0]?.steps.find((s) => s.command === 'typecheck')?.status).toBe('failed');
      expect(done.checks[1]?.status).toBe('passed');
      expect(done.checks[1]?.simulated).toBe(false);
      // Contrôles du runner (dont l'analyse de sécurité) et contrôles de Processia, tous réussis.
      const steps = done.checks[1]?.steps ?? [];
      expect(steps.map((s) => s.status).filter((status) => status !== 'passed')).toEqual([]);
      expect(steps.map((s) => s.script ?? s.command)).toEqual(
        expect.arrayContaining(['check:sast', 'control_files', 'access_control', 'conformity']),
      );
      expect(done.review?.verdict).toBeDefined();
      expect(done.recette).toMatchObject({ allowed: false, reason: 'NOT_APPROVED' });
      expect(done.fixRounds['typecheck']).toBe(1);
      expect(done.tasks.filter((t) => t.status === 'done')).toHaveLength(5);
      expect(done.spentEur).toBeLessThan(20);
    }, 1_800_000);
  },
);
