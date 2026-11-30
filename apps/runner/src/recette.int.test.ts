import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '@processia/config/logger';
import type { RunnerRecetteReport, RunnerRecetteStartTask } from '@processia/contracts';
import { docker } from './docker/cli.js';
import { DockerDriver } from './docker/driver.js';
import { Runner } from './runner.js';
import { LocalOnlyStorage } from './storage.js';
import { testConfig } from './testing/harness.js';

/**
 * Environnements de recette (WP-32) : démarrage, réponse sur le port dédié, destruction. Exigent
 * Docker et l'image `node:22-bookworm-slim` (déjà utilisée par l'image de production).
 */

const PREFIX = 'runner-test-';
const config = testConfig({ allowlistPath: '' });
const driver = new DockerDriver(config);
let runner: Runner;
const started: string[] = [];
const MISSION = randomUUID();

const COMPOSE = `
services:
  web:
    image: node:22-bookworm-slim
    command:
      - node
      - -e
      - "require('http').createServer((q,r)=>r.end('recette ok '+process.env.APP_NAME)).listen(3000)"
    environment:
      APP_NAME: pilote
    ports:
      - "3000:3000"
    labels:
      processia.runner.kind: gateway
    depends_on: [db]
  db:
    image: node:22-bookworm-slim
    command: ["node", "-e", "setInterval(()=>{},1000)"]
    volumes:
      - data:/data
volumes:
  data: {}
`;

function startTask(overrides: Partial<RunnerRecetteStartTask> = {}): RunnerRecetteStartTask {
  return {
    kind: 'recette.start',
    taskId: randomUUID(),
    missionId: MISSION,
    projectName: `t${randomUUID().slice(0, 8)}`,
    compose: COMPOSE,
    entry: { service: 'web', port: 3000 },
    readiness: { path: '/', timeoutSeconds: 60 },
    ...overrides,
  };
}

function recette(report: unknown): RunnerRecetteReport {
  return report as RunnerRecetteReport;
}

async function resources(project: string): Promise<string[]> {
  const selector = `label=com.docker.compose.project=${project}`;
  const containers = await docker(['ps', '-a', '--filter', selector, '--format', '{{.Names}}']);
  const networks = await docker(['network', 'ls', '--filter', selector, '--format', '{{.Name}}']);
  const volumes = await docker(['volume', 'ls', '--filter', selector, '--format', '{{.Name}}']);
  const gateway = await docker([
    'ps',
    '-a',
    '--filter',
    `name=${project}-gw`,
    '--format',
    '{{.Names}}',
  ]);
  return [containers, networks, volumes, gateway]
    .flatMap((result) => result.stdout.split('\n'))
    .filter((name) => name !== '');
}

beforeAll(() => {
  runner = new Runner({
    config,
    driver,
    storage: new LocalOnlyStorage(),
    logger: createLogger({ service: 'runner-test', level: 'silent' }),
  });
});

afterAll(async () => {
  for (const name of started) await driver.environments.down(`${PREFIX}rec-${name}`);
});

describe('runner : environnement de recette', () => {
  it('démarre un compose sur un port dédié, répond, puis est détruit', async () => {
    const task = startTask();
    started.push(task.projectName);
    const project = `${PREFIX}rec-${task.projectName}`;
    const report = recette(await runner.handle(task));
    expect(report.status, report.error).toBe('running');
    expect(report.port).toBeGreaterThanOrEqual(config.recettePortMin);
    expect(report.port).toBeLessThanOrEqual(config.recettePortMax);
    expect(report.url).toBe(`http://127.0.0.1:${String(report.port)}`);

    const response = await fetch(report.url ?? '');
    expect(await response.text()).toBe('recette ok pilote');

    // Réseaux internes : le service n'a aucune route vers l'extérieur.
    const web = await docker([
      'ps',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      'label=com.docker.compose.service=web',
      '--format',
      '{{.Names}}',
    ]);
    const probe = await docker([
      'exec',
      web.stdout.trim(),
      'node',
      '-e',
      "fetch('https://registry.npmjs.org',{signal:AbortSignal.timeout(4000)}).then(()=>console.log('OUT')).catch((e)=>console.log('BLOCKED',e.cause?.code??e.name))",
    ]);
    expect(probe.stdout).toContain('BLOCKED');
    // Les étiquettes du compose sont retirées : il ne peut pas se faire passer pour une passerelle.
    const labels = await docker([
      'inspect',
      '--format',
      '{{json .Config.Labels}}',
      web.stdout.trim(),
    ]);
    expect(labels.stdout).not.toContain('processia.runner');
    // Limites imposées.
    const limits = await docker([
      'inspect',
      '--format',
      '{{.HostConfig.Memory}} {{.HostConfig.PidsLimit}}',
      web.stdout.trim(),
    ]);
    expect(limits.stdout.trim()).toBe(`${String(512 * 1024 * 1024)} 256`);

    const stop = recette(
      await runner.handle({
        kind: 'recette.stop',
        taskId: randomUUID(),
        missionId: MISSION,
        projectName: task.projectName,
      }),
    );
    expect(stop.status).toBe('stopped');
    expect(await resources(project)).toEqual([]);
    await expect(fetch(report.url ?? '', { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
  }, 240_000);

  it('arrêter un environnement d’une autre mission est refusé ; arrêter l’absent est sans effet', async () => {
    const task = startTask();
    started.push(task.projectName);
    expect(recette(await runner.handle(task)).status).toBe('running');
    const foreign = recette(
      await runner.handle({
        kind: 'recette.stop',
        taskId: randomUUID(),
        missionId: randomUUID(),
        projectName: task.projectName,
      }),
    );
    expect(foreign.status).toBe('refused');
    expect(foreign.refusals[0]?.code).toBe('PROJECT_UNKNOWN');
    expect((await resources(`${PREFIX}rec-${task.projectName}`)).length).toBeGreaterThan(0);

    const duplicate = recette(await runner.handle(startTask({ projectName: task.projectName })));
    expect(duplicate.status).toBe('refused');
    expect(duplicate.refusals[0]?.code).toBe('PROJECT_EXISTS');

    const stop = {
      kind: 'recette.stop' as const,
      taskId: randomUUID(),
      missionId: MISSION,
      projectName: task.projectName,
    };
    expect(recette(await runner.handle(stop)).status).toBe('stopped');
    expect(recette(await runner.handle({ ...stop, taskId: randomUUID() })).status).toBe('stopped');
  }, 240_000);

  it('refuse un port déjà pris', async () => {
    const first = startTask({ port: 18_550 });
    started.push(first.projectName);
    expect(recette(await runner.handle(first)).status).toBe('running');
    const second = startTask({ port: 18_550 });
    started.push(second.projectName);
    const report = recette(await runner.handle(second));
    expect(report.status).toBe('refused');
    expect(report.refusals[0]?.code).toBe('PORT_UNAVAILABLE');
    expect(await resources(`${PREFIX}rec-${second.projectName}`)).toEqual([]);
    await runner.handle({
      kind: 'recette.stop',
      taskId: randomUUID(),
      missionId: MISSION,
      projectName: first.projectName,
    });
  }, 240_000);

  it('détruit les environnements expirés', async () => {
    const task = startTask({ ttlSeconds: 60 });
    started.push(task.projectName);
    expect(recette(await runner.handle(task)).status).toBe('running');
    const later = new Runner({
      config,
      driver,
      storage: new LocalOnlyStorage(),
      logger: createLogger({ service: 'runner-test', level: 'silent' }),
      now: () => new Date(Date.now() + 2 * 3600 * 1000),
    });
    const reaped = await later.reapExpiredEnvironments();
    expect(reaped).toContain(`${PREFIX}rec-${task.projectName}`);
    expect(await resources(`${PREFIX}rec-${task.projectName}`)).toEqual([]);
  }, 240_000);

  it('refuse un compose qui sortirait du conteneur, sans rien démarrer', async () => {
    const cases: [string, string, string][] = [
      [
        'privileged',
        COMPOSE.replace('    depends_on: [db]', '    privileged: true'),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'montage de l’hôte',
        COMPOSE.replace('    depends_on: [db]', '    volumes:\n      - /:/host'),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'réseau de l’hôte',
        COMPOSE.replace('    depends_on: [db]', '    network_mode: host'),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'capacité ajoutée',
        COMPOSE.replace('    depends_on: [db]', '    cap_add: [SYS_ADMIN]'),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'fichier d’environnement',
        COMPOSE.replace('    depends_on: [db]', '    env_file: /etc/passwd'),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'construction',
        COMPOSE.replace(
          'image: node:22-bookworm-slim\n    command:\n      - node\n      - -e\n      - "require',
          'build: .\n    command:\n      - node\n      - -e\n      - "require',
        ),
        'COMPOSE_FORBIDDEN',
      ],
      [
        'image hors liste',
        COMPOSE.replace(
          'image: node:22-bookworm-slim\n    command:\n      - node',
          'image: alpine:3\n    command:\n      - node',
        ),
        'IMAGE_NOT_ALLOWED',
      ],
      ['yaml invalide', 'services: [oops', 'COMPOSE_INVALID'],
    ];
    for (const [label, compose, code] of cases) {
      const task = startTask({ compose });
      started.push(task.projectName);
      const report = recette(await runner.handle(task));
      expect(report.status, label).toBe('refused');
      expect(
        report.refusals.map((refusal) => refusal.code),
        label,
      ).toContain(code);
      expect(await resources(`${PREFIX}rec-${task.projectName}`), label).toEqual([]);
    }
  }, 240_000);

  it('un service qui ne répond pas fait échouer le démarrage et tout est détruit', async () => {
    const compose = COMPOSE.replace('listen(3000)', 'listen(3001)');
    const task = startTask({ compose, readiness: { path: '/', timeoutSeconds: 5 } });
    started.push(task.projectName);
    const report = recette(await runner.handle(task));
    expect(report.status).toBe('failed');
    expect(report.error).toContain("n'a pas répondu");
    expect(await resources(`${PREFIX}rec-${task.projectName}`)).toEqual([]);
  }, 240_000);
});
