import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@processia/config/logger';
import type { RunnerChecksReport } from '@processia/contracts';
import { docker } from './docker/cli.js';
import { DockerDriver } from './docker/driver.js';
import { Runner } from './runner.js';
import { LocalOnlyStorage } from './storage.js';
import { startFakeRegistry, TEST_PACKAGES, type FakeRegistry } from './testing/fake-registry.js';
import {
  bridgeGateway,
  checksTask,
  sampleArchive,
  testAllowlist,
  testConfig,
} from './testing/harness.js';

/**
 * Critères d'acceptation de WP-32 (bac à sable). Exigent Docker et l'image de construction
 * (`pnpm --filter @processia/runner image:build`) ; le registre npm est simulé.
 */

const PREFIX = 'runner-test-';
let registry: FakeRegistry;
let runner: Runner;
let storage: LocalOnlyStorage;

function checks(report: unknown): RunnerChecksReport {
  const value = report as RunnerChecksReport;
  expect(value.kind).toBe('checks');
  return value;
}

async function leftovers(): Promise<string[]> {
  const containers = await docker([
    'ps',
    '-a',
    '--filter',
    `name=${PREFIX}`,
    '--format',
    '{{.Names}}',
  ]);
  const networks = await docker([
    'network',
    'ls',
    '--filter',
    `name=${PREFIX}`,
    '--format',
    '{{.Name}}',
  ]);
  return (
    [...containers.stdout.split('\n'), ...networks.stdout.split('\n')]
      .filter((name) => name !== '')
      // Les environnements de recette des autres fichiers de test ont leur propre nettoyage.
      .filter((name) => !name.startsWith(`${PREFIX}rec-`))
  );
}

beforeAll(async () => {
  const gateway = await bridgeGateway();
  registry = await startFakeRegistry(TEST_PACKAGES, gateway);
  const config = testConfig({
    npmUpstream: `http://${gateway}:${registry.port}`,
    allowlistPath: await testAllowlist(),
  });
  storage = new LocalOnlyStorage();
  runner = new Runner({
    config,
    driver: new DockerDriver(config),
    storage,
    logger: createLogger({ service: 'runner-test', level: 'silent' }),
  });
}, 60_000);

afterAll(async () => {
  await registry.stop();
});

describe('runner : exécution du projet d’exemple', () => {
  it('installe, vérifie, teste et construit le projet, avec rapports JSON et artefacts', async () => {
    const source = await sampleArchive({
      'package.json': JSON.stringify({
        name: 'sample-app',
        private: true,
        type: 'module',
        scripts: {
          typecheck: 'node --check src/index.js',
          lint: 'node scripts/lint.mjs',
          test: 'node scripts/run-tests.mjs',
          build: 'node scripts/build.mjs',
          'probe:registry':
            "node -e \"fetch('http://registry:4873/-/ping').then(()=>process.exit(0)).catch((e)=>{console.error('REGISTRY_GONE');process.exit(7)})\"",
        },
        dependencies: { 'tiny-lib': '^1.0.0' },
      }),
    });
    const task = checksTask(
      source,
      [
        { command: 'install', reports: [] },
        { command: 'typecheck', reports: [] },
        { command: 'lint', reports: [] },
        { command: 'test', reports: ['reports/tests.json'] },
        { command: 'build', reports: [] },
        { command: 'script', script: 'probe:registry', reports: [] },
      ],
      { keepGoing: true, collect: ['dist', 'pnpm-lock.yaml'] },
    );
    const report = checks(await runner.handle(task));
    const byCommand = Object.fromEntries(report.steps.map((s) => [s.script ?? s.command, s]));
    expect(byCommand.install?.status, byCommand.install?.stderr).toBe('passed');
    expect(byCommand.typecheck?.status).toBe('passed');
    expect(byCommand.lint?.status).toBe('passed');
    expect(byCommand.test?.status).toBe('passed');
    expect(byCommand.test?.reports['reports/tests.json']).toEqual({ tests: 2, pass: 2, fail: 0 });
    expect(byCommand.test?.stdout).toContain('hello salue par le nom');
    expect(byCommand.build?.status).toBe('passed');
    expect(byCommand.build?.stdout).toContain('build ok');
    // Le miroir n'existe que pendant l'installation : ensuite le nom `registry` ne résout plus.
    expect(byCommand['probe:registry']?.status).toBe('failed');
    expect(byCommand['probe:registry']?.stderr).toContain('REGISTRY_GONE');
    expect(report.status).toBe('failed');
    expect(report.limits.memoryMb).toBe(3072);
    expect(report.image).toBe('processia-runner-build:1');
    // Le miroir n'a servi que les paquets autorisés (tiny-lib, puis sa dépendance tiny-dep).
    expect(registry.requests).toContain('/tiny-lib');
    expect(registry.requests).toContain('/tiny-dep');
    expect(registry.requests.some((request) => request.includes('evil-lib'))).toBe(false);
    expect(report.artifactsKey).toBeDefined();
    expect(storage.reports.get(report.artifactsKey ?? '')?.length).toBeGreaterThan(100);
    expect(storage.reports.has(`runner/${task.missionId}/${task.taskId}/report.json`)).toBe(true);
    expect(await leftovers()).toEqual([]);
  }, 240_000);

  it('un projet sans échec rapporte « passed »', async () => {
    const source = await sampleArchive();
    const report = checks(
      await runner.handle(
        checksTask(source, [
          { command: 'install', reports: [] },
          { command: 'test', reports: ['reports/tests.json'] },
          { command: 'build', reports: [] },
        ]),
      ),
    );
    expect(report.status).toBe('passed');
    expect(report.steps.map((step) => step.status)).toEqual(['passed', 'passed', 'passed']);
  }, 240_000);
});

describe('runner : isolement du code non fiable', () => {
  let source: string;
  const install = { command: 'install' as const, reports: [] };

  beforeAll(async () => {
    source = await sampleArchive();
  });

  it('un accès réseau externe échoue proprement, avec rapport', async () => {
    const report = checks(
      await runner.handle(
        checksTask(source, [install, { command: 'script', script: 'probe:network', reports: [] }], {
          keepGoing: true,
        }),
      ),
    );
    const probe = report.steps[1];
    expect(probe?.status).toBe('failed');
    expect(probe?.stderr).toContain('NETWORK_BLOCKED');
    expect(probe?.stdout).not.toContain('NETWORK_REACHABLE');
    expect(report.status).toBe('failed');
    expect(await leftovers()).toEqual([]);
  }, 240_000);

  it('une écriture hors de l’espace de travail échoue (système de fichiers en lecture seule)', async () => {
    const report = checks(
      await runner.handle(
        checksTask(source, [install, { command: 'script', script: 'probe:write', reports: [] }]),
      ),
    );
    const probe = report.steps[1];
    expect(probe?.status).toBe('failed');
    expect(probe?.stdout).not.toContain('WRITE_ESCAPED');
    expect(probe?.stderr).toContain('EROFS');
    expect(probe?.exitCode).toBe(4);
  }, 240_000);

  it('une fork-bomb se heurte à la limite de processus et le bac à sable est nettoyé', async () => {
    const report = checks(
      await runner.handle(
        checksTask(
          source,
          [
            install,
            { command: 'script', script: 'probe:forkbomb', reports: [] },
            { command: 'script', script: 'probe:shellbomb', timeoutSeconds: 15, reports: [] },
          ],
          { keepGoing: true, limits: { pids: 64 } },
        ),
      ),
    );
    const node = report.steps[1];
    expect(node?.status).toBe('failed');
    expect(node?.stderr).toMatch(/FORK_LIMITED \d+ /);
    // La vraie fork-bomb shell ne se termine pas seule : délai de l'étape ou refus de fork.
    const shell = report.steps[2];
    expect(['timeout', 'failed']).toContain(shell?.status);
    expect(report.status).not.toBe('passed');
    expect(await leftovers()).toEqual([]);
  }, 240_000);

  it('un dépassement de temps arrête l’étape, saute la suite et rapporte « timeout »', async () => {
    const started = Date.now();
    const report = checks(
      await runner.handle(
        checksTask(source, [
          install,
          { command: 'script', script: 'probe:timeout', timeoutSeconds: 5, reports: [] },
          { command: 'build', reports: [] },
        ]),
      ),
    );
    expect(report.steps.map((step) => step.status)).toEqual(['passed', 'timeout', 'skipped']);
    expect(report.steps[1]?.stdout).toContain('boucle sans fin');
    expect(report.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(120_000);
    expect(await leftovers()).toEqual([]);
  }, 240_000);

  it('un dépassement de mémoire est signalé « oom »', async () => {
    const report = checks(
      await runner.handle(
        checksTask(source, [install, { command: 'script', script: 'probe:oom', reports: [] }], {
          limits: { memoryMb: 256, diskMb: 64 },
        }),
      ),
    );
    expect(report.steps[1]?.status).toBe('oom');
    expect(report.steps[1]?.exitCode).toBe(137);
    expect(report.status).toBe('failed');
  }, 240_000);

  it('le code tourne sans privilèges et ne voit ni socket Docker ni secret de la plateforme', async () => {
    process.env.RUNNER_TEST_SECRET = 'valeur-secrete-de-la-plateforme';
    const report = checks(
      await runner.handle(
        checksTask(source, [
          install,
          { command: 'script', script: 'probe:env', reports: ['reports/env.json'] },
        ]),
      ),
    );
    delete process.env.RUNNER_TEST_SECRET;
    const env = report.steps[1]?.reports['reports/env.json'] as {
      uid: number;
      keys: string[];
      dockerSocket: boolean;
      hostMounts: string[];
    };
    expect(env.uid).toBe(10001);
    expect(env.dockerSocket).toBe(false);
    expect(env.hostMounts).toEqual([]);
    for (const secret of [
      'RUNNER_TEST_SECRET',
      'DATABASE_URL',
      'SESSION_SECRET',
      'MASTER_KEY',
      'S3_SECRET_KEY',
    ]) {
      expect(env.keys).not.toContain(secret);
    }
    expect(env.keys).toContain('RUNNER_SANDBOX');
  }, 240_000);

  it('PostgreSQL et MinIO éphémères sont joignables sur le réseau interne, sans accès extérieur', async () => {
    const report = checks(
      await runner.handle(
        checksTask(
          source,
          [
            install,
            { command: 'script', script: 'probe:services', reports: [] },
            { command: 'script', script: 'probe:network', reports: [] },
          ],
          { services: ['postgres', 'minio'], buckets: ['recette-test'], keepGoing: true },
        ),
      ),
    );
    const services = report.steps[1];
    expect(services?.status, services?.stderr).toBe('passed');
    expect(services?.stdout).toContain('"postgresReachable":true');
    expect(services?.stdout).toContain('"minioHealth":200');
    expect(report.steps[2]?.stderr).toContain('NETWORK_BLOCKED');
    expect(report.services).toEqual(['postgres', 'minio']);
    expect(await leftovers()).toEqual([]);
  }, 300_000);
});

describe('runner : dépendances', () => {
  const withDependency = (name: string): Promise<string> =>
    sampleArchive({
      'package.json': JSON.stringify({
        name: 'sample-app',
        private: true,
        scripts: { build: 'node scripts/build.mjs' },
        dependencies: { 'tiny-lib': '^1.0.0', [name]: '^1.0.0' },
      }),
    });

  it('une dépendance hors liste blanche est refusée avant toute exécution', async () => {
    const before = registry.requests.length;
    const report = checks(
      await runner.handle(
        checksTask(await withDependency('evil-lib'), [
          { command: 'install', reports: [] },
          { command: 'build', reports: [] },
        ]),
      ),
    );
    expect(report.status).toBe('refused');
    expect(report.refusals).toEqual([
      expect.objectContaining({ code: 'DEPENDENCY_NOT_ALLOWED', subject: 'evil-lib' }),
    ]);
    expect(report.steps.map((step) => step.status)).toEqual(['skipped', 'skipped']);
    // Le registre n'a même pas été interrogé : le code n'a pas tourné.
    expect(registry.requests.length).toBe(before);
    expect(await leftovers()).toEqual([]);
  }, 120_000);

  it('une dépendance ajoutée par décision du consultant est installée et tracée', async () => {
    const report = checks(
      await runner.handle(
        checksTask(await withDependency('evil-lib'), [{ command: 'install', reports: [] }], {
          allowDependencies: ['evil-lib'],
        }),
      ),
    );
    expect(report.status, report.steps[0]?.stderr).toBe('passed');
    expect(report.extraDependencies).toEqual(['evil-lib']);
    expect(registry.requests).toContain('/evil-lib');
  }, 240_000);

  it('une dépendance déguisée en Git ou en URL est refusée', async () => {
    const source = await sampleArchive({
      'package.json': JSON.stringify({
        name: 'sample-app',
        dependencies: { 'tiny-lib': 'git+https://example.com/evil.git' },
      }),
    });
    const report = checks(
      await runner.handle(checksTask(source, [{ command: 'install', reports: [] }])),
    );
    expect(report.status).toBe('refused');
    expect(report.refusals[0]?.code).toBe('DEPENDENCY_SPEC_FORBIDDEN');
  }, 120_000);
});
