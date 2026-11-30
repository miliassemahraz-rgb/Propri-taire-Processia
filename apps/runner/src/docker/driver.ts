import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { RunnerConfig } from '../config.js';
import type {
  EnvironmentDriver,
  ExecResult,
  ExecSpec,
  SandboxDriver,
  SandboxSession,
  SessionSpec,
  Sidecar,
  SidecarSpec,
} from '../driver.js';
import { docker, dockerOk } from './cli.js';
import { DockerEnvironments } from './environments.js';

/** Étiquette commune des ressources du runner : le nettoyage ne touche que ce qui la porte. */
export const LABEL = 'processia.runner';

export const WORKSPACE = '/workspace';
const SANDBOX_USER = '10001:10001';

function shortId(taskId: string): string {
  return taskId.replace(/-/g, '').slice(0, 12);
}

function ownerFlags(config: RunnerConfig, taskId: string, kind: string): string[] {
  return [
    '--label',
    `${LABEL}=1`,
    '--label',
    `${LABEL}.prefix=${config.prefix}`,
    '--label',
    `${LABEL}.task=${taskId}`,
    '--label',
    `${LABEL}.kind=${kind}`,
    '--label',
    `${LABEL}.created=${String(Date.now())}`,
  ];
}

function tmpfsFlag(path: string, sizeMb: number, ownerSandbox: boolean): string[] {
  const owner = ownerSandbox ? ',uid=10001,gid=10001' : '';
  return ['--tmpfs', `${path}:rw,exec,nosuid,nodev,size=${String(sizeMb)}m${owner}`];
}

class DockerSidecar implements Sidecar {
  constructor(readonly name: string) {}

  async exec(argv: readonly string[], timeoutMs: number): Promise<ExecResult> {
    const started = Date.now();
    const result = await docker(['exec', this.name, ...argv], { timeoutMs });
    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      timedOut: result.timedOut,
      oomKilled: false,
      durationMs: Date.now() - started,
    };
  }

  async stop(): Promise<void> {
    await docker(['rm', '-f', '-v', this.name]);
  }
}

class DockerSession implements SandboxSession {
  private readonly containerName: string;
  private readonly networkName: string;
  private readonly sidecars: DockerSidecar[] = [];
  private killed = false;
  private destroyed = false;

  constructor(
    private readonly config: RunnerConfig,
    private readonly spec: SessionSpec,
  ) {
    const id = shortId(spec.taskId);
    this.containerName = `${config.prefix}${id}-sandbox`;
    this.networkName = `${config.prefix}${id}-net`;
  }

  get dead(): boolean {
    return this.killed;
  }

  /** Crée le réseau interne (sans route vers l'extérieur) et le conteneur du bac à sable. */
  async create(): Promise<void> {
    const { config, spec } = this;
    const { limits } = spec;
    try {
      await dockerOk([
        'network',
        'create',
        '--internal',
        '--driver',
        'bridge',
        ...ownerFlags(config, spec.taskId, 'network'),
        this.networkName,
      ]);
      const env = Object.entries(spec.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
      await dockerOk([
        'run',
        '-d',
        '--name',
        this.containerName,
        ...ownerFlags(config, spec.taskId, 'sandbox'),
        '--network',
        this.networkName,
        // Système de fichiers de l'image en lecture seule : seuls /workspace et /tmp sont inscriptibles.
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--user',
        SANDBOX_USER,
        '--init',
        '--memory',
        `${String(limits.memoryMb)}m`,
        '--memory-swap',
        `${String(limits.memoryMb)}m`,
        '--cpus',
        String(limits.cpus),
        '--pids-limit',
        String(limits.pids),
        '--ulimit',
        'nofile=4096:4096',
        '--ulimit',
        'core=0',
        '--shm-size',
        '256m',
        ...tmpfsFlag(WORKSPACE, limits.diskMb, true),
        ...tmpfsFlag('/tmp', 512, true),
        '-w',
        WORKSPACE,
        ...env,
        spec.image,
        'sleep',
        'infinity',
      ]);
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  async putArchive(archive: Readable | Buffer): Promise<{ ok: boolean; detail: string }> {
    // L'archive n'est jamais extraite sur l'hôte : `tar` tourne dans le bac à sable.
    const result = await docker(
      ['exec', '-i', this.containerName, 'tar', '-xz', '-C', WORKSPACE, '--no-same-owner'],
      { input: archive, timeoutMs: 120_000 },
    );
    return { ok: result.code === 0, detail: result.stderr.trim().slice(0, 300) };
  }

  async exec(spec: ExecSpec): Promise<ExecResult> {
    const started = Date.now();
    if (this.killed) {
      return {
        exitCode: null,
        stdout: '',
        stderr: 'Conteneur arrêté.',
        truncated: false,
        timedOut: false,
        oomKilled: false,
        durationMs: 0,
      };
    }
    const env = Object.entries(spec.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const result = await docker(['exec', ...env, this.containerName, ...spec.argv], {
      timeoutMs: spec.timeoutMs,
    });
    let oomKilled = false;
    if (result.timedOut) {
      // Un code qui dépasse son délai ne mérite plus aucune confiance : on tue tout le conteneur.
      this.killed = true;
      await docker(['kill', this.containerName]);
    } else if (result.code === 137) {
      const state = await docker(['inspect', '-f', '{{.State.OOMKilled}}', this.containerName]);
      oomKilled = state.stdout.trim() === 'true';
    }
    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      timedOut: result.timedOut,
      oomKilled,
      durationMs: Date.now() - started,
    };
  }

  async readFile(relativePath: string, maxBytes: number): Promise<Buffer | null> {
    if (this.killed) return null;
    const result = await docker(
      [
        'exec',
        this.containerName,
        'sh',
        '-c',
        'test -f "$1" && head -c "$2" -- "$1"',
        'sh',
        `${WORKSPACE}/${relativePath}`,
        String(maxBytes + 1),
      ],
      { binary: true, maxBinaryBytes: maxBytes + 2, timeoutMs: 20_000 },
    );
    if (result.code !== 0 || result.data === undefined || result.data.length > maxBytes)
      return null;
    return result.data;
  }

  async archive(relativePaths: readonly string[], maxBytes: number): Promise<Buffer | null> {
    if (this.killed || relativePaths.length === 0) return null;
    const result = await docker(
      [
        'exec',
        this.containerName,
        'tar',
        '-czf',
        '-',
        '-C',
        WORKSPACE,
        '--ignore-failed-read',
        '--',
        ...relativePaths,
      ],
      { binary: true, maxBinaryBytes: maxBytes, timeoutMs: 120_000 },
    );
    if (result.overflow || result.data === undefined || result.data.length < 100) return null;
    return result.data;
  }

  async startSidecar(spec: SidecarSpec): Promise<Sidecar> {
    const name = `${this.config.prefix}${shortId(this.spec.taskId)}-${spec.alias}`;
    const env = Object.entries(spec.env ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    const tmpfs = Object.entries(spec.tmpfs ?? {}).flatMap(([path, size]) =>
      tmpfsFlag(path, size, false),
    );
    const sidecar = new DockerSidecar(name);
    this.sidecars.push(sidecar);
    await dockerOk([
      'create',
      '--name',
      name,
      ...ownerFlags(this.config, this.spec.taskId, 'sidecar'),
      '--network',
      spec.egress === true ? 'bridge' : this.networkName,
      ...(spec.egress === true ? [] : ['--network-alias', spec.alias]),
      '--cap-drop',
      'ALL',
      ...(spec.capAdd ?? []).flatMap((cap) => ['--cap-add', cap]),
      '--security-opt',
      'no-new-privileges',
      ...(spec.user === undefined ? [] : ['--user', spec.user]),
      ...(spec.readOnly === true ? ['--read-only'] : []),
      '--init',
      '--memory',
      `${String(spec.memoryMb)}m`,
      '--memory-swap',
      `${String(spec.memoryMb)}m`,
      '--pids-limit',
      String(spec.pids),
      ...tmpfs,
      ...env,
      spec.image,
      ...(spec.command ?? []),
    ]);
    if (spec.egress === true) {
      await dockerOk(['network', 'connect', '--alias', spec.alias, this.networkName, name]);
    }
    for (const file of spec.files ?? []) {
      // `docker cp` depuis l'entrée standard : aucun fichier temporaire sur l'hôte.
      const base = file.path.split('/').pop() ?? 'file';
      const dir = file.path.slice(0, file.path.length - base.length) || '/';
      await dockerOk(['cp', '-', `${name}:${dir}`], { input: tarOf(base, file.content) });
    }
    await dockerOk(['start', name]);
    return sidecar;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const sidecar of this.sidecars) await sidecar.stop();
    await docker(['rm', '-f', '-v', this.containerName]);
    await docker(['network', 'rm', this.networkName]);
  }
}

/** Archive `tar` d'un seul fichier (format ustar), pour `docker cp -`. */
export function tarOf(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  header.write(
    Math.floor(Date.now() / 1000)
      .toString(8)
      .padStart(11, '0') + '\0',
    136,
    'ascii',
  );
  header.write('        ', 148, 'ascii');
  header.write('0', 156, 'ascii');
  header.write('ustar\0' + '00', 257, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}

export class DockerDriver implements SandboxDriver {
  readonly name = 'docker';
  readonly environments: EnvironmentDriver;

  constructor(private readonly config: RunnerConfig) {
    this.environments = new DockerEnvironments(config);
  }

  async ensureImage(image: string): Promise<void> {
    const result = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (result.code !== 0) {
      throw new Error(
        `Image du runner introuvable (${image}). La construire : pnpm --filter @processia/runner image:build`,
      );
    }
  }

  async createSession(spec: SessionSpec): Promise<SandboxSession> {
    const session = new DockerSession(this.config, spec);
    await session.create();
    return session;
  }

  /** Supprime conteneurs et réseaux de tâches (hors environnements de recette) trop anciens. */
  async sweep(olderThanMs: number): Promise<number> {
    const cutoff = Date.now() - olderThanMs;
    let removed = 0;
    const listed = await docker([
      'ps',
      '-a',
      '--filter',
      `label=${LABEL}.prefix=${this.config.prefix}`,
      '--format',
      `{{.Names}}|{{.Label "${LABEL}.created"}}|{{.Label "${LABEL}.kind"}}`,
    ]);
    for (const line of listed.stdout.split('\n')) {
      const [name, created, kind] = line.split('|');
      if (name === undefined || name === '' || kind === 'gateway') continue;
      if (Number(created) > cutoff) continue;
      await docker(['rm', '-f', '-v', name]);
      removed += 1;
    }
    const networks = await docker([
      'network',
      'ls',
      '--filter',
      `label=${LABEL}.prefix=${this.config.prefix}`,
      '--filter',
      `label=${LABEL}.kind=network`,
      '--format',
      `{{.Name}}|{{index .Labels "${LABEL}.created"}}`,
    ]);
    for (const line of networks.stdout.split('\n')) {
      const [name, created] = line.split('|');
      if (name === undefined || name === '' || Number(created) > cutoff) continue;
      await docker(['network', 'rm', name]);
    }
    return removed;
  }
}

/** Mot de passe aléatoire pour les services éphémères d'une tâche (jamais journalisé). */
export function randomSecret(bytes = 18): string {
  return randomBytes(bytes).toString('hex');
}
