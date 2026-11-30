import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunnerChecksTask } from '@processia/contracts';
import type { RunnerConfig } from '../config.js';
import { docker } from '../docker/cli.js';
import { packFiles } from './tar.js';

/** Projet d'exemple des tests du runner. */
export const SAMPLE_APP_DIR = fileURLToPath(new URL('../../fixtures/sample-app/', import.meta.url));

async function listFiles(dir: string, base = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(dir, base), { withFileTypes: true })) {
    const relative = base === '' ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(dir, relative)));
    else out.push(relative);
  }
  return out.sort();
}

/**
 * Archive du projet d'exemple. `overrides` remplace ou ajoute des fichiers (`null` : retire) ;
 * retourne le chemin de l'archive (source `local`).
 */
export async function sampleArchive(
  overrides: Record<string, string | null> = {},
): Promise<string> {
  const files: Record<string, string> = {};
  for (const relative of await listFiles(SAMPLE_APP_DIR)) {
    files[relative] = await readFile(join(SAMPLE_APP_DIR, relative), 'utf8');
  }
  for (const [path, content] of Object.entries(overrides)) {
    if (content === null) delete files[path];
    else files[path] = content;
  }
  const dir = await mkdtemp(join(tmpdir(), 'runner-sample-'));
  const path = join(dir, 'workspace.tar.gz');
  await writeFile(path, packFiles(files));
  return path;
}

/** Liste blanche de test (fichier temporaire) : `tiny-lib` seulement. */
export async function testAllowlist(names: string[] = ['tiny-lib']): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'runner-allow-'));
  const path = join(dir, 'dependencies.json');
  await writeFile(path, JSON.stringify({ version: 1, dependencies: names }));
  return path;
}

/** Adresse de la passerelle du réseau `bridge` de Docker : l'hôte vu depuis un conteneur à sortie. */
export async function bridgeGateway(): Promise<string> {
  const result = await docker([
    'network',
    'inspect',
    'bridge',
    '--format',
    '{{(index .IPAM.Config 0).Gateway}}',
  ]);
  const gateway = result.stdout.trim();
  if (result.code !== 0 || gateway === '')
    throw new Error('Passerelle du réseau bridge introuvable.');
  return gateway;
}

export function testConfig(overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    driver: 'docker',
    image: 'processia-runner-build:1',
    prefix: 'runner-test-',
    npmUpstream: 'http://127.0.0.1:1',
    allowlistPath: '',
    concurrency: 1,
    allowLocalSources: true,
    postgresImage: 'postgres:17',
    minioImage: 'pgsty/minio:RELEASE.2026-08-04T00-00-00Z',
    gatewayImage: 'node:22-bookworm-slim',
    mirrorImage: 'node:22-bookworm-slim',
    recetteImagePrefixes: ['node:'],
    recettePortMin: 18_500,
    recettePortMax: 18_599,
    recetteTtlSeconds: 600,
    ...overrides,
  };
}

export function checksTask(
  source: string,
  steps: RunnerChecksTask['steps'],
  overrides: Partial<RunnerChecksTask> = {},
): RunnerChecksTask {
  return {
    kind: 'checks',
    taskId: randomUUID(),
    missionId: randomUUID(),
    source: { kind: 'local', path: source },
    steps,
    keepGoing: false,
    collect: [],
    services: [],
    buckets: [],
    allowDependencies: [],
    limits: {},
    ...overrides,
  };
}
