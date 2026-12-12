import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Échec de démarrage du worker : le message dit quoi installer ou configurer. */
export class GenerationNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GenerationNotReadyError';
  }
}

/**
 * Le worker écrit les projets avec `git` et copie le squelette : sans l'un ou l'autre, chaque
 * génération échouerait à l'exécution. On le vérifie au démarrage pour échouer clairement.
 */
export async function assertGenerationReady(
  skeletonDir: string,
  gitVersion: () => Promise<unknown> = () => run('git', ['--version']),
): Promise<void> {
  try {
    if (!(await stat(join(skeletonDir, 'package.json'))).isFile()) throw new Error('not a file');
  } catch {
    throw new GenerationNotReadyError(
      `Squelette de l'application introuvable : ${skeletonDir} (définir APPGEN_SKELETON_DIR, voir le RUNBOOK).`,
    );
  }
  try {
    await gitVersion();
  } catch {
    throw new GenerationNotReadyError(
      "Le CLI « git » est introuvable : il est exigé par l'agent de génération (image du worker).",
    );
  }
}
