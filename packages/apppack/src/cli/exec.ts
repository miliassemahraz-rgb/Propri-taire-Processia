import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';

export interface ExecOptions {
  env?: Record<string, string>;
  cwd?: string;
  /** Écrit la sortie standard dans ce fichier (créé en 0600, jamais écrasé). */
  stdoutFile?: string;
  /** Lit l'entrée standard depuis ce fichier. */
  stdinFile?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  /** Fin de la sortie d'erreur (64 Kio au plus). */
  stderr: string;
}

/** Lance un programme sans shell : les arguments ne sont jamais interprétés. */
export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

const TAIL = 64 * 1024;

export const realExec: Exec = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.stdinFile === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const out =
      options.stdoutFile === undefined
        ? null
        : createWriteStream(options.stdoutFile, { flags: 'wx', mode: 0o600 });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out !== null) return;
      stdout = (stdout + chunk.toString('utf8')).slice(-8 * TAIL);
    });
    if (out !== null) child.stdout?.pipe(out);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-TAIL);
    });
    if (options.stdinFile !== undefined && child.stdin !== null) {
      const input = createReadStream(options.stdinFile);
      input.on('error', () => child.stdin?.destroy());
      child.stdin.on('error', () => undefined);
      input.pipe(child.stdin);
    }
    const timer =
      options.timeoutMs === undefined
        ? null
        : setTimeout(() => {
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 5000).unref();
          }, options.timeoutMs);
    child.on('error', (error) => {
      if (timer !== null) clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (timer !== null) clearTimeout(timer);
      const finish = (): void =>
        resolve({ code: code ?? (signal === null ? 1 : 128), stdout, stderr });
      if (out === null) finish();
      else out.end(finish);
    });
  });
