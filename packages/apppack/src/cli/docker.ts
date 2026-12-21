import { join } from 'node:path';
import { CliError } from './errors.js';
import type { Exec, ExecOptions, ExecResult } from './exec.js';
import { redact } from './secrets.js';

export interface ComposeContext {
  exec: Exec;
  /** Dossier d'installation. */
  root: string;
  project: string;
  /** Dossier du paquet extrait (contient `compose.yaml`). */
  releaseDir: string;
  composeFile: string;
  /** Valeurs à masquer dans les messages. */
  secrets: readonly string[];
}

/** Appels à `docker compose` pour une version installée : jamais de shell, jamais de `-v` sur `down`. */
export class Compose {
  constructor(private readonly ctx: ComposeContext) {}

  private base(): string[] {
    return [
      'compose',
      '--project-name',
      this.ctx.project,
      '--project-directory',
      this.ctx.releaseDir,
      '-f',
      join(this.ctx.releaseDir, this.ctx.composeFile),
      '--env-file',
      join(this.ctx.root, '.env'),
    ];
  }

  async run(args: string[], options?: ExecOptions): Promise<ExecResult> {
    const result = await this.ctx.exec('docker', [...this.base(), ...args], options);
    return { ...result, stderr: redact(result.stderr, this.ctx.secrets) };
  }

  async runOk(args: string[], code: string, options?: ExecOptions): Promise<ExecResult> {
    const result = await this.run(args, options);
    if (result.code !== 0) throw new CliError(code, tail(result.stderr));
    return result;
  }

  /**
   * `up -d --wait` : échoue si un service s'arrête ou n'est pas sain avant le délai. Un démarrage
   * complet retire les conteneurs de services que ce fichier ne déclare plus (aiguillage, ancienne
   * version après `retire`) : sans cela ils resteraient « exited » et fausseraient le contrôle de santé.
   */
  up(timeoutSeconds: number, services: string[] = []): Promise<ExecResult> {
    return this.runOk(
      [
        'up',
        '-d',
        '--wait',
        '--wait-timeout',
        String(timeoutSeconds),
        ...(services.length === 0 ? ['--remove-orphans'] : services),
      ],
      'START_FAILED',
    );
  }

  /** Arrête les conteneurs et le réseau du projet ; les volumes (données) sont conservés. */
  down(): Promise<ExecResult> {
    return this.run(['down', '--remove-orphans', '--timeout', '30']);
  }

  stop(services: string[]): Promise<ExecResult> {
    return this.run(['stop', '--timeout', '30', ...services]);
  }

  async states(): Promise<{ service: string; state: string; health: string }[]> {
    const result = await this.run(['ps', '--all', '--format', 'json']);
    if (result.code !== 0) return [];
    const rows: { service: string; state: string; health: string }[] = [];
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const item = JSON.parse(line) as { Service?: string; State?: string; Health?: string };
        rows.push({
          service: item.Service ?? '?',
          state: item.State ?? '?',
          health: item.Health ?? '',
        });
      } catch {
        // ligne non JSON (avertissement) : ignorée
      }
    }
    return rows;
  }
}

export function tail(text: string, lines = 12): string {
  return text.trim().split('\n').slice(-lines).join('\n');
}

/** Prérequis : démon Docker joignable et Compose v2. */
export async function checkDocker(exec: Exec): Promise<{ server: string; compose: string }> {
  let server: ExecResult;
  try {
    server = await exec('docker', ['version', '--format', '{{.Server.Version}}']);
  } catch {
    throw new CliError('DOCKER_MISSING');
  }
  if (server.code !== 0) throw new CliError('DOCKER_MISSING');
  let compose: ExecResult;
  try {
    compose = await exec('docker', ['compose', 'version', '--short']);
  } catch {
    throw new CliError('COMPOSE_MISSING');
  }
  const version = compose.stdout.trim().replace(/^v/, '');
  if (compose.code !== 0 || Number.parseInt(version.split('.')[0] ?? '0', 10) < 2) {
    throw new CliError('COMPOSE_MISSING');
  }
  return { server: server.stdout.trim(), compose: version };
}
