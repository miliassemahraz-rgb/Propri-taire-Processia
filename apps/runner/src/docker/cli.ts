import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

/** Conserve le début et la fin d'un flux : le milieu d'une sortie trop longue est perdu. */
export class HeadTailBuffer {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private dropped = false;

  constructor(
    private readonly headLimit: number,
    private readonly tailLimit: number,
  ) {}

  push(chunk: Buffer): void {
    let rest = chunk;
    if (this.head.length < this.headLimit) {
      const take = Math.min(this.headLimit - this.head.length, rest.length);
      this.head = Buffer.concat([this.head, rest.subarray(0, take)]);
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.tail = Buffer.concat([this.tail, rest]);
    if (this.tail.length > this.tailLimit * 2) {
      this.tail = this.tail.subarray(this.tail.length - this.tailLimit);
      this.dropped = true;
    }
  }

  get truncated(): boolean {
    return this.dropped || this.tail.length > this.tailLimit;
  }

  toString(): string {
    const tail =
      this.tail.length > this.tailLimit
        ? this.tail.subarray(this.tail.length - this.tailLimit)
        : this.tail;
    const head = this.head.toString('utf8');
    return this.truncated
      ? `${head}\n[… sortie tronquée …]\n${tail.toString('utf8')}`
      : head + tail.toString('utf8');
  }
}

export interface DockerOptions {
  /** Entrée standard : un tampon ou un flux (archive de l'espace de travail). */
  input?: Buffer | Readable;
  timeoutMs?: number;
  /** Taille maximale capturée par flux ; au-delà, le début et la fin sont gardés. */
  headBytes?: number;
  tailBytes?: number;
  /** Capture binaire (archive `tar`) : tout est gardé, borné par `maxBinaryBytes`. */
  binary?: boolean;
  maxBinaryBytes?: number;
  /** Environnement du processus `docker` (à défaut : celui du runner, sans secret supplémentaire). */
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Interrompt la commande (le processus `docker` est tué). */
  signal?: AbortSignal;
}

export interface DockerResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Contenu binaire de la sortie standard (si `binary`). */
  data?: Buffer;
  timedOut: boolean;
  truncated: boolean;
  /** `true` si la capture binaire a dépassé `maxBinaryBytes`. */
  overflow: boolean;
}

/**
 * Lance `docker <args>` sans shell (arguments passés tels quels : aucune interprétation d'un nom
 * ou d'une valeur venant du projet). Ne rejette jamais pour un code de sortie non nul.
 */
export function docker(
  args: readonly string[],
  options: DockerOptions = {},
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, {
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: options.env ?? process.env,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const headBytes = options.headBytes ?? 16 * 1024;
    const tailBytes = options.tailBytes ?? 48 * 1024;
    const out = new HeadTailBuffer(headBytes, tailBytes);
    const err = new HeadTailBuffer(headBytes, tailBytes);
    const binary: Buffer[] = [];
    let binaryBytes = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        code,
        stdout: out.toString(),
        stderr: err.toString(),
        ...(options.binary === true ? { data: Buffer.concat(binary) } : {}),
        timedOut,
        truncated: out.truncated || err.truncated,
        overflow,
      });
    };
    const onAbort = (): void => {
      child.kill('SIGKILL');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted === true) onAbort();

    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, options.timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (options.binary === true) {
        const max = options.maxBinaryBytes ?? 64 * 1024 * 1024;
        if (binaryBytes + chunk.length > max) {
          overflow = true;
          child.kill('SIGKILL');
          return;
        }
        binary.push(chunk);
        binaryBytes += chunk.length;
      } else {
        out.push(chunk);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      err.push(Buffer.from(`docker : ${error.message}`));
      finish(null);
    });
    child.on('close', (code) => finish(code));

    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => undefined); // le conteneur peut refermer l'entrée avant la fin
      if (Buffer.isBuffer(options.input)) child.stdin.end(options.input);
      else options.input.pipe(child.stdin);
    }
  });
}

/** Comme `docker`, mais lève une erreur (sans sortie du projet) si le code n'est pas 0. */
export async function dockerOk(
  args: readonly string[],
  options: DockerOptions = {},
): Promise<DockerResult> {
  const result = await docker(args, options);
  if (result.code !== 0) {
    const verb = args.slice(0, 2).join(' ');
    throw new Error(
      `docker ${verb} a échoué (code ${String(result.code)}) : ${result.stderr.trim().slice(0, 400)}`,
    );
  }
  return result;
}
