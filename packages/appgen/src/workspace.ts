import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { pathRefusal, type FileChange } from '@processia/ai';

const run = promisify(execFile);

export class WorkspaceError extends Error {
  constructor(
    readonly code:
      | 'UNSAFE_PATH'
      | 'PROTECTED_PATH'
      | 'FILE_NOT_FOUND'
      | 'REPLACE_NOT_FOUND'
      | 'REPLACE_AMBIGUOUS'
      | 'GIT_FAILED',
    readonly path: string,
    cause?: unknown,
  ) {
    super(`${code} : ${path}`, cause === undefined ? undefined : { cause });
    this.name = 'WorkspaceError';
  }
}

/** Dossiers jamais copiés du squelette. */
const SKELETON_EXCLUDED = new Set([
  'node_modules',
  '.next',
  'dist',
  '.turbo',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
]);

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Processia',
  GIT_AUTHOR_EMAIL: 'appgen@processia.invalid',
  GIT_COMMITTER_NAME: 'Processia',
  GIT_COMMITTER_EMAIL: 'appgen@processia.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

export interface OpenWorkspaceOptions {
  /** Dépôt existant (bundle Git lu dans S3) ; absent : première génération de la mission. */
  bundle?: Uint8Array | null;
  /** Branche de travail de la version (`gen/v3`). */
  branch: string;
  /** Branche de la version précédente : point de départ d'une génération incrémentale. */
  baseBranch?: string | null;
  /** Dossier du squelette (`templates/app-skeleton`) copié pour une première génération. */
  skeletonDir: string;
  /**
   * Démarrage neuf (pas une reprise) : si la branche existe déjà (génération précédente annulée
   * ou abandonnée en cours de route), elle est recréée depuis `baseBranch` ou le squelette au lieu
   * d'être continuée.
   */
  fresh?: boolean;
}

/**
 * Espace de travail Git d'une mission (spécification 1.2). Le dépôt vit dans un dossier temporaire
 * du worker et se persiste en un seul fichier (bundle Git) dans le stockage S3 de la plateforme,
 * cloisonné par mission. Chaque tâche est un commit ; une version = une branche.
 *
 * Aucun code du projet n'est exécuté ici : seulement `git` (archive, commit, bundle), jamais un
 * script du projet (ADR 0042, point 3).
 */
export class GitWorkspace {
  private constructor(
    readonly dir: string,
    readonly branch: string,
  ) {}

  static async open(options: OpenWorkspaceOptions): Promise<GitWorkspace> {
    const dir = await mkdtemp(join(tmpdir(), 'appgen-ws-'));
    const ws = new GitWorkspace(dir, options.branch);
    try {
      await ws.git(['init', '-q', '-b', 'main']);
      if (options.bundle !== undefined && options.bundle !== null) {
        const file = join(dir, '.git', 'incoming.bundle');
        await writeFile(file, options.bundle);
        await ws.git(['fetch', '-q', '--update-head-ok', file, '+refs/heads/*:refs/heads/*']);
        await rm(file, { force: true });
      }
      let branches = await ws.branches();
      if (options.fresh === true && branches.includes(options.branch)) {
        // HEAD est sur `main` (non née ou distincte) : la branche de travail peut être supprimée.
        await ws.git(['branch', '-q', '-D', options.branch]);
        branches = await ws.branches();
      }
      if (branches.includes(options.branch)) {
        await ws.git(['checkout', '-q', '-f', options.branch]);
      } else if (options.baseBranch !== undefined && options.baseBranch !== null) {
        if (!branches.includes(options.baseBranch)) {
          throw new WorkspaceError('GIT_FAILED', options.baseBranch);
        }
        await ws.git(['checkout', '-q', '-f', '-B', options.branch, options.baseBranch]);
      } else {
        await ws.git(['checkout', '-q', '-f', '-B', options.branch]);
        await copySkeleton(options.skeletonDir, dir);
        await ws.commit('Squelette de départ (templates/app-skeleton)');
      }
      return ws;
    } catch (error) {
      await ws.dispose();
      throw error;
    }
  }

  private async git(args: string[]): Promise<string> {
    try {
      const { stdout } = await run('git', args, {
        cwd: this.dir,
        env: { ...process.env, ...GIT_ENV },
        maxBuffer: 512 * 1024 * 1024,
        encoding: 'utf8',
      });
      return stdout;
    } catch (error) {
      throw new WorkspaceError('GIT_FAILED', args[0] ?? 'git', error);
    }
  }

  async branches(): Promise<string[]> {
    const out = await this.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    return out.split('\n').filter((line) => line !== '');
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  /** Fichiers suivis du projet, triés. */
  async files(): Promise<string[]> {
    return (await this.git(['ls-files']))
      .split('\n')
      .filter((line) => line !== '')
      .sort();
  }

  async exists(path: string): Promise<boolean> {
    try {
      return (await stat(join(this.dir, path))).isFile();
    } catch {
      return false;
    }
  }

  /** Contenu d'un fichier ; `null` s'il n'existe pas ou si le chemin n'est pas sûr. */
  async read(path: string): Promise<string | null> {
    if (pathRefusal(path) === 'UNSAFE_PATH') return null;
    try {
      return await readFile(join(this.dir, path), 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Applique des modifications de fichiers, toutes ou aucune. Refuse un chemin hors du projet ou
   * de contrôle (`checks/`, configuration) : l'IA ne peut ni les modifier ni les contourner.
   */
  async apply(changes: readonly FileChange[]): Promise<string[]> {
    const next = new Map<string, string | null>();
    const current = async (path: string): Promise<string | null> =>
      next.has(path) ? (next.get(path) ?? null) : this.read(path);
    for (const change of changes) {
      const refusal = pathRefusal(change.path);
      if (refusal !== null) throw new WorkspaceError(refusal, change.path);
      if (change.op === 'write') {
        next.set(change.path, change.content);
      } else if (change.op === 'delete') {
        if ((await current(change.path)) === null) {
          throw new WorkspaceError('FILE_NOT_FOUND', change.path);
        }
        next.set(change.path, null);
      } else {
        const before = await current(change.path);
        if (before === null) throw new WorkspaceError('FILE_NOT_FOUND', change.path);
        const count = before.split(change.search).length - 1;
        if (count === 0) throw new WorkspaceError('REPLACE_NOT_FOUND', change.path);
        if (count > 1) throw new WorkspaceError('REPLACE_AMBIGUOUS', change.path);
        next.set(
          change.path,
          before.replace(change.search, () => change.replacement),
        );
      }
    }
    for (const [path, content] of next) {
      const full = join(this.dir, path);
      if (content === null) {
        await rm(full, { force: true });
      } else {
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, content);
      }
    }
    return [...next.keys()].sort();
  }

  /** Commit de tout l'état courant ; `null` si rien n'a changé. */
  async commit(message: string): Promise<string | null> {
    await this.git(['add', '-A']);
    const status = await this.git(['status', '--porcelain']);
    if (status.trim() === '') return null;
    await this.git(['commit', '-q', '-m', message]);
    return this.head();
  }

  /** Archive `.tar.gz` d'une révision (racine du projet, sans dossier englobant) pour le runner. */
  async archive(revision = 'HEAD'): Promise<Buffer> {
    const { stdout } = await run('git', ['archive', '--format=tar.gz', revision], {
      cwd: this.dir,
      env: { ...process.env, ...GIT_ENV },
      encoding: 'buffer',
      maxBuffer: 512 * 1024 * 1024,
    });
    return stdout;
  }

  /** Dépôt entier (toutes les branches) en un fichier : c'est ce qu'on stocke dans S3. */
  async bundle(): Promise<Buffer> {
    const file = join(this.dir, '.git', 'out.bundle');
    await this.git(['bundle', 'create', '-q', file, '--branches']);
    const data = await readFile(file);
    await rm(file, { force: true });
    return data;
  }

  /** Différence unifiée entre deux révisions (relecture du consultant, WP-34). */
  async diff(from: string, to = 'HEAD'): Promise<string> {
    return this.git(['diff', '--no-color', '-M', from, to]);
  }

  /**
   * Révision de départ d'une génération : la fin de la version précédente (`baseBranch`), sinon le
   * squelette (premier commit). La différence d'une génération est celle de ce commit à `HEAD`.
   */
  async baseRevision(baseBranch: string | null): Promise<string> {
    if (baseBranch !== null) return (await this.git(['rev-parse', baseBranch])).trim();
    const roots = (await this.git(['rev-list', '--max-parents=0', 'HEAD'])).trim().split('\n');
    const root = roots.at(-1);
    if (root === undefined || root === '') throw new WorkspaceError('GIT_FAILED', 'rev-list');
    return root;
  }

  /** Fichiers du projet en texte (chemin -> contenu), pour les contrôles de Processia. */
  async snapshot(maxBytes = 1_000_000): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const path of await this.files()) {
      if (pathRefusal(path) === 'UNSAFE_PATH') continue;
      try {
        const full = join(this.dir, path);
        if ((await stat(full)).size > maxBytes) continue;
        out.set(path, await readFile(full, 'utf8'));
      } catch {
        // fichier supprimé entre-temps : ignoré
      }
    }
    return out;
  }

  async dispose(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
  }
}

async function copySkeleton(from: string, to: string): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (SKELETON_EXCLUDED.has(entry.name)) continue;
    await cp(join(from, entry.name), join(to, entry.name), {
      recursive: true,
      filter: (source) => !SKELETON_EXCLUDED.has(source.split('/').pop() ?? ''),
    });
  }
}
