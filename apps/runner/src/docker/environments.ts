import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerConfig } from '../config.js';
import type {
  ComposeConfig,
  EnvironmentDriver,
  EnvironmentInfo,
  EnvironmentUpSpec,
} from '../driver.js';
import { docker, dockerOk } from './cli.js';

const LABEL = 'processia.runner';

/** Programme de la passerelle : relais TCP du port 8080 vers le service d'entrée. */
export const GATEWAY_SCRIPT =
  "const net=require('net');const h=process.env.TARGET_HOST,p=Number(process.env.TARGET_PORT);" +
  'net.createServer((c)=>{const u=net.connect(p,h);const k=()=>{c.destroy();u.destroy()};' +
  "c.pipe(u);u.pipe(c);c.on('error',k);u.on('error',k);c.on('close',k);u.on('close',k)})" +
  ".listen(8080,'0.0.0.0');";

/** Environnement du processus `docker compose` : rien de ce que le runner détient (base, S3, clés). */
function composeEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of keep) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Environnements de recette sur Docker local (compose, puis passerelle de publication). */
export class DockerEnvironments implements EnvironmentDriver {
  constructor(private readonly config: RunnerConfig) {}

  async normalizeCompose(compose: string): Promise<{ config: ComposeConfig } | { error: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'runner-compose-'));
    try {
      await writeFile(join(dir, 'compose.yaml'), compose, { mode: 0o600 });
      // Résolution sans interpolation ni lecture de fichiers de l'hôte (`env_file`, chemins).
      const result = await docker(
        [
          'compose',
          '--project-directory',
          dir,
          '-f',
          join(dir, 'compose.yaml'),
          '-p',
          'runner-normalize',
          'config',
          '--format',
          'json',
          '--no-interpolate',
          '--no-env-resolution',
          '--no-path-resolution',
        ],
        { cwd: dir, env: composeEnv(), timeoutMs: 30_000, headBytes: 4096, tailBytes: 4096 },
      );
      if (result.code !== 0) {
        return { error: result.stderr.trim().replace(dir, '.').slice(0, 400) };
      }
      return { config: JSON.parse(result.stdout) as ComposeConfig };
    } catch (error) {
      return { error: error instanceof Error ? error.message.slice(0, 300) : 'compose illisible' };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async up(spec: EnvironmentUpSpec): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'runner-up-'));
    try {
      const file = join(dir, 'compose.json');
      await writeFile(file, JSON.stringify({ ...spec.config, name: spec.project }), {
        mode: 0o600,
      });
      await dockerOk(
        [
          'compose',
          '--project-directory',
          dir,
          '-p',
          spec.project,
          '-f',
          file,
          'up',
          '-d',
          '--wait',
          '--wait-timeout',
          '180',
          '--no-build',
          '--pull',
          'missing',
          '--quiet-pull',
        ],
        { cwd: dir, env: composeEnv(), timeoutMs: 240_000, headBytes: 4096, tailBytes: 4096 },
      );
      const gateway = `${spec.project}-gw`;
      await dockerOk([
        'run',
        '-d',
        '--name',
        gateway,
        '--label',
        `${LABEL}=1`,
        '--label',
        `${LABEL}.prefix=${this.config.prefix}`,
        '--label',
        `${LABEL}.kind=gateway`,
        '--label',
        `${LABEL}.project=${spec.project}`,
        '--label',
        `${LABEL}.mission=${spec.missionId}`,
        '--label',
        `${LABEL}.task=${spec.taskId}`,
        '--label',
        `${LABEL}.port=${String(spec.hostPort)}`,
        '--label',
        `${LABEL}.expires=${String(spec.expiresAtMs)}`,
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--user',
        '1000:1000',
        '--memory',
        '128m',
        '--memory-swap',
        '128m',
        '--pids-limit',
        '64',
        '-p',
        `127.0.0.1:${String(spec.hostPort)}:8080`,
        '-e',
        `TARGET_HOST=${spec.entry.service}`,
        '-e',
        `TARGET_PORT=${String(spec.entry.port)}`,
        this.config.gatewayImage,
        'node',
        '-e',
        GATEWAY_SCRIPT,
      ]);
      const networks = await docker([
        'network',
        'ls',
        '--filter',
        `label=com.docker.compose.project=${spec.project}`,
        '--format',
        '{{.Name}}',
      ]);
      for (const network of networks.stdout.split('\n').filter((name) => name !== '')) {
        await dockerOk(['network', 'connect', network, gateway]);
      }
    } catch (error) {
      await this.down(spec.project);
      throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async inspect(project: string): Promise<EnvironmentInfo | null> {
    const result = await docker([
      'inspect',
      '--format',
      `{{index .Config.Labels "${LABEL}.mission"}}|{{index .Config.Labels "${LABEL}.port"}}|{{index .Config.Labels "${LABEL}.expires"}}|{{index .Config.Labels "${LABEL}.prefix"}}`,
      `${project}-gw`,
    ]);
    if (result.code !== 0) return null;
    const [mission, port, expires, prefix] = result.stdout.trim().split('|');
    if (prefix !== this.config.prefix || mission === undefined) return null;
    return {
      project,
      missionId: mission,
      hostPort: Number(port),
      expiresAtMs: Number(expires),
    };
  }

  async list(): Promise<EnvironmentInfo[]> {
    const result = await docker([
      'ps',
      '-a',
      '--filter',
      `label=${LABEL}.kind=gateway`,
      '--filter',
      `label=${LABEL}.prefix=${this.config.prefix}`,
      '--format',
      `{{.Label "${LABEL}.project"}}|{{.Label "${LABEL}.mission"}}|{{.Label "${LABEL}.port"}}|{{.Label "${LABEL}.expires"}}`,
    ]);
    const items: EnvironmentInfo[] = [];
    for (const line of result.stdout.split('\n')) {
      const [project, mission, port, expires] = line.split('|');
      if (project === undefined || project === '' || mission === undefined) continue;
      items.push({
        project,
        missionId: mission,
        hostPort: Number(port),
        expiresAtMs: Number(expires),
      });
    }
    return items;
  }

  async down(project: string): Promise<void> {
    // Suppression par étiquette de projet : ne dépend ni du fichier compose ni du binaire compose.
    await docker(['rm', '-f', '-v', `${project}-gw`]);
    const selector = `label=com.docker.compose.project=${project}`;
    const containers = await docker(['ps', '-a', '-q', '--filter', selector]);
    const ids = containers.stdout.split('\n').filter((id) => id !== '');
    if (ids.length > 0) await docker(['rm', '-f', '-v', ...ids]);
    const networks = await docker(['network', 'ls', '-q', '--filter', selector]);
    const networkIds = networks.stdout.split('\n').filter((id) => id !== '');
    if (networkIds.length > 0) await docker(['network', 'rm', ...networkIds]);
    const volumes = await docker(['volume', 'ls', '-q', '--filter', selector]);
    const volumeNames = volumes.stdout.split('\n').filter((name) => name !== '');
    if (volumeNames.length > 0) await docker(['volume', 'rm', '-f', ...volumeNames]);
  }

  async portAvailable(port: number): Promise<boolean> {
    for (const env of await this.list()) if (env.hostPort === port) return false;
    return new Promise((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => {
        server.close(() => resolve(true));
      });
    });
  }
}
