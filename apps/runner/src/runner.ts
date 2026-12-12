import { readFile } from 'node:fs/promises';
import type { Logger } from '@processia/config/logger';
import {
  runnerArtifactsKey,
  runnerReportKey,
  runnerTaskSchema,
  workspaceKeyPrefix,
  type RunnerChecksReport,
  type RunnerChecksTask,
  type RunnerRecetteReport,
  type RunnerRecetteStartTask,
  type RunnerRecetteStopTask,
  type RunnerRefusal,
  type RunnerReport,
  type RunnerStep,
  type RunnerStepReport,
  type RunnerTask,
} from '@processia/contracts';
import { checkManifests, extendAllowlist, loadAllowlist, type Allowlist } from './allowlist.js';
import { hardenCompose, precheckComposeText } from './compose.js';
import {
  resolveLimits,
  STEP_TIMEOUT_SECONDS,
  type EffectiveLimits,
  type RunnerConfig,
} from './config.js';
import type { ExecResult, SandboxDriver, SandboxSession, Sidecar } from './driver.js';
import { randomSecret } from './docker/driver.js';
import { SourceError, type RunnerStorage } from './storage.js';

const MAX_REPORT_FILE_BYTES = 1024 * 1024;
const MAX_ARTIFACTS_BYTES = 50 * 1024 * 1024;
const REGISTRY_PORT = 4873;

/** Environnement de base de toutes les commandes : aucune variable ni secret de la plateforme. */
const BASE_ENV: Record<string, string> = {
  HOME: '/tmp/home',
  TMPDIR: '/tmp',
  XDG_CACHE_HOME: '/tmp/home/.cache',
  XDG_CONFIG_HOME: '/tmp/home/.config',
  XDG_DATA_HOME: '/tmp/home/.local/share',
  PNPM_HOME: '/tmp/home/pnpm',
  npm_config_store_dir: '/workspace/.pnpm-store',
  npm_config_update_notifier: 'false',
  // pnpm ne doit pas tenter de télécharger la version demandée par `packageManager`.
  npm_config_manage_package_manager_versions: 'false',
  CI: 'true',
  LANG: 'C.UTF-8',
  RUNNER_SANDBOX: '1',
  CHROMIUM_NO_SANDBOX: '1',
  NEXT_TELEMETRY_DISABLED: '1',
  DO_NOT_TRACK: '1',
};

export interface RunnerDeps {
  config: RunnerConfig;
  driver: SandboxDriver;
  storage: RunnerStorage;
  logger: Logger;
  /** Source du miroir npm (fichier `mirror.js` ou `mirror.ts` à côté de ce module). */
  loadMirrorSource?: () => Promise<{ content: Buffer; extension: string }>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}

async function defaultMirrorSource(): Promise<{ content: Buffer; extension: string }> {
  for (const extension of ['js', 'ts']) {
    try {
      const content = await readFile(new URL(`./mirror.${extension}`, import.meta.url));
      return { content, extension };
    } catch {
      // essai suivant
    }
  }
  throw new Error('Source du miroir npm introuvable.');
}

function stepArgv(step: RunnerStep): string[] {
  switch (step.command) {
    case 'install':
      return [
        'sh',
        '-c',
        // `.npmrc` du projet retiré (il pourrait désigner un autre registre) ; scripts et
        // `.pnpmfile.cjs` ignorés ; l'adresse du registre vient du runner seul.
        'find /workspace -name .npmrc -not -path "*/node_modules/*" -delete 2>/dev/null; ' +
          `exec pnpm install --ignore-scripts --ignore-pnpmfile --reporter=append-only --registry "http://registry:${String(REGISTRY_PORT)}/"`,
      ];
    case 'typecheck':
      return ['pnpm', 'run', 'typecheck'];
    case 'lint':
      return ['pnpm', 'run', 'lint'];
    case 'test':
      return ['pnpm', 'run', 'test'];
    case 'build':
      return ['pnpm', 'run', 'build'];
    case 'e2e':
      return ['pnpm', 'run', 'test:e2e'];
    case 'a11y':
      return ['pnpm', 'run', 'test:a11y'];
    case 'script':
      return ['pnpm', 'run', step.script ?? ''];
  }
}

function emptyStep(step: RunnerStep, status: RunnerStepReport['status']): RunnerStepReport {
  return {
    command: step.command,
    ...(step.script === undefined ? {} : { script: step.script }),
    status,
    exitCode: null,
    durationMs: 0,
    stdout: '',
    stderr: '',
    truncated: false,
    reports: {},
  };
}

/** Exclusion mutuelle simple : l'attribution des ports de recette ne doit pas se chevaucher. */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export class Runner {
  private readonly portLock = new Mutex();
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: RunnerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /** Traite une tâche brute (venant de la file) : valide, exécute, enregistre le rapport. */
  async handle(raw: unknown): Promise<RunnerReport> {
    const parsed = runnerTaskSchema.safeParse(raw);
    if (!parsed.success) {
      // Aucun contenu de la tâche n'est journalisé : seulement les chemins des champs fautifs.
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
      throw new Error(`Tâche du runner invalide : ${fields.join(', ')}`);
    }
    const report = await this.run(parsed.data);
    await this.persist(parsed.data, report);
    return report;
  }

  async run(task: RunnerTask): Promise<RunnerReport> {
    this.deps.logger.info(
      { taskId: task.taskId, missionId: task.missionId, kind: task.kind },
      'Tâche du runner reçue',
    );
    const report =
      task.kind === 'checks'
        ? await this.runChecks(task)
        : task.kind === 'recette.start'
          ? await this.startEnvironment(task)
          : await this.stopEnvironment(task);
    this.deps.logger.info(
      {
        taskId: task.taskId,
        missionId: task.missionId,
        kind: task.kind,
        status: report.status,
        refusals: report.refusals.map((refusal) => refusal.code),
      },
      'Tâche du runner terminée',
    );
    return report;
  }

  private async persist(task: RunnerTask, report: RunnerReport): Promise<void> {
    try {
      await this.deps.storage.putObject(
        runnerReportKey(task.missionId, task.taskId),
        Buffer.from(JSON.stringify(report)),
        'application/json',
      );
    } catch (error) {
      this.deps.logger.error(
        { taskId: task.taskId, error: error instanceof Error ? error.name : 'erreur' },
        'Rapport du runner non enregistré',
      );
    }
  }

  // -------------------------------------------------------------------------------------------
  // Contrôles

  private async runChecks(task: RunnerChecksTask): Promise<RunnerChecksReport> {
    const { config, driver, logger } = this.deps;
    const startedAt = this.now();
    const limits = resolveLimits(task.limits);
    const base = {
      kind: 'checks' as const,
      taskId: task.taskId,
      missionId: task.missionId,
      ...(task.revision === undefined ? {} : { revision: task.revision }),
      image: config.image,
      limits,
      services: task.services,
    };
    const finish = (
      status: RunnerChecksReport['status'],
      fields: Partial<RunnerChecksReport> = {},
    ): RunnerChecksReport => {
      const finishedAt = this.now();
      return {
        ...base,
        status,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        steps: [],
        refusals: [],
        extraDependencies: [],
        ...fields,
      };
    };
    const skipped = (): RunnerStepReport[] => task.steps.map((step) => emptyStep(step, 'skipped'));

    if (
      task.source.kind === 's3' &&
      !task.source.key.startsWith(workspaceKeyPrefix(task.missionId))
    ) {
      return finish('refused', {
        steps: skipped(),
        refusals: [
          {
            code: 'SOURCE_REFUSED',
            subject: 'source',
            detail: "La clé de l'archive n'appartient pas aux espaces de travail de la mission.",
          },
        ],
      });
    }

    let session: SandboxSession | undefined;
    try {
      await driver.ensureImage(config.image);
      session = await driver.createSession({
        taskId: task.taskId,
        missionId: task.missionId,
        image: config.image,
        limits,
        env: BASE_ENV,
      });
      return await this.executeChecks(task, session, limits, finish, skipped);
    } catch (error) {
      if (error instanceof SourceError) {
        return finish('refused', {
          steps: skipped(),
          refusals: [{ code: error.code, subject: 'source', detail: error.message }],
        });
      }
      const message = error instanceof Error ? error.message.slice(0, 400) : 'erreur inconnue';
      logger.error({ taskId: task.taskId, error: message }, 'Échec du runner');
      return finish('error', { steps: skipped(), error: message });
    } finally {
      if (session !== undefined) {
        await session.destroy().catch((error: unknown) => {
          logger.error(
            { taskId: task.taskId, error: error instanceof Error ? error.name : 'erreur' },
            'Nettoyage du bac à sable incomplet',
          );
        });
      }
    }
  }

  private async executeChecks(
    task: RunnerChecksTask,
    session: SandboxSession,
    limits: EffectiveLimits,
    finish: (
      status: RunnerChecksReport['status'],
      fields?: Partial<RunnerChecksReport>,
    ) => RunnerChecksReport,
    skipped: () => RunnerStepReport[],
  ): Promise<RunnerChecksReport> {
    const deadline = this.now().getTime() + limits.taskTimeoutSeconds * 1000;

    const archive = await this.deps.storage.openArchive(
      task.source,
      this.deps.config.allowLocalSources,
    );
    const put = await session.putArchive(archive);
    if (!put.ok) {
      return finish('refused', {
        steps: skipped(),
        refusals: [
          {
            code: 'SOURCE_REFUSED',
            subject: 'archive',
            detail: `Archive illisible : ${put.detail}`,
          },
        ],
      });
    }
    await session.exec({ argv: ['mkdir', '-p', '/tmp/home'], timeoutMs: 20_000 });

    // Contrôle des dépendances AVANT toute exécution du code du projet.
    const allowlist = await loadAllowlist(this.deps.config.allowlistPath);
    const manifests = await this.readManifests(session);
    const { refusals, extraDependencies } = checkManifests(
      manifests,
      allowlist,
      task.allowDependencies,
    );
    if (refusals.length > 0)
      return finish('refused', { steps: skipped(), refusals, extraDependencies });
    const effective = extendAllowlist(allowlist, task.allowDependencies);

    const steps: RunnerStepReport[] = [];
    const serviceEnv: Record<string, string> = {};
    const sidecars: Sidecar[] = [];
    try {
      await this.startServices(task, session, serviceEnv, sidecars);
      let aborted = false;
      let timedOut = false;
      let failed = false;
      for (const step of task.steps) {
        if (aborted || session.dead) {
          steps.push(emptyStep(step, 'skipped'));
          continue;
        }
        const remainingMs = deadline - this.now().getTime();
        if (remainingMs <= 1000) {
          steps.push(emptyStep(step, 'timeout'));
          timedOut = true;
          aborted = true;
          continue;
        }
        const result = await this.runStep(task, session, step, remainingMs, effective, serviceEnv);
        steps.push(result);
        if (result.status === 'timeout') timedOut = true;
        if (result.status !== 'passed') {
          failed = true;
          if (!task.keepGoing || step.command === 'install' || result.status === 'timeout') {
            aborted = true;
          }
        }
      }
      let artifactsKey: string | undefined;
      if (task.collect.length > 0 && !session.dead) {
        const data = await session.archive(task.collect, MAX_ARTIFACTS_BYTES);
        if (data !== null) {
          artifactsKey = runnerArtifactsKey(task.missionId, task.taskId);
          await this.deps.storage.putObject(artifactsKey, data, 'application/gzip');
        }
      }
      const status = timedOut ? 'timeout' : failed ? 'failed' : 'passed';
      return finish(status, {
        steps,
        extraDependencies,
        ...(artifactsKey === undefined ? {} : { artifactsKey }),
      });
    } finally {
      for (const sidecar of sidecars) await sidecar.stop().catch(() => undefined);
    }
  }

  /** Lit les `package.json` du projet (hors `node_modules`) pour le contrôle des dépendances. */
  private async readManifests(session: SandboxSession): Promise<{ path: string; json: unknown }[]> {
    const found = await session.exec({
      argv: [
        'find',
        '/workspace',
        '-maxdepth',
        '5',
        '(',
        '-name',
        'node_modules',
        '-o',
        '-name',
        '.pnpm-store',
        ')',
        '-prune',
        '-o',
        '-name',
        'package.json',
        '-type',
        'f',
        '-print',
      ],
      timeoutMs: 30_000,
    });
    const paths = found.stdout
      .split('\n')
      .filter((line) => line.startsWith('/workspace/'))
      .slice(0, 60);
    const manifests: { path: string; json: unknown }[] = [];
    for (const path of paths) {
      const relative = path.slice('/workspace/'.length);
      const content = await session.readFile(relative, MAX_REPORT_FILE_BYTES);
      let json: unknown = null;
      try {
        json = content === null ? null : JSON.parse(content.toString('utf8'));
      } catch {
        json = null;
      }
      manifests.push({ path: relative, json });
    }
    return manifests;
  }

  private async startServices(
    task: RunnerChecksTask,
    session: SandboxSession,
    env: Record<string, string>,
    sidecars: Sidecar[],
  ): Promise<void> {
    const { config } = this.deps;
    if (task.services.includes('postgres')) {
      const password = randomSecret();
      const pg = await session.startSidecar({
        alias: 'postgres',
        image: config.postgresImage,
        env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: password, POSTGRES_DB: 'app' },
        command: [
          'postgres',
          '-c',
          'fsync=off',
          '-c',
          'synchronous_commit=off',
          '-c',
          'full_page_writes=off',
        ],
        tmpfs: { '/var/lib/postgresql/data': 512 },
        capAdd: ['CHOWN', 'SETUID', 'SETGID', 'FOWNER', 'DAC_OVERRIDE'],
        memoryMb: 512,
        pids: 256,
      });
      sidecars.push(pg);
      await this.waitFor(
        () => pg.exec(['pg_isready', '-h', '127.0.0.1', '-U', 'app', '-d', 'app'], 5000),
        60,
        'PostgreSQL éphémère',
      );
      env.DATABASE_URL = `postgres://app:${password}@postgres:5432/app`;
      env.PGHOST = 'postgres';
      env.PGPORT = '5432';
      env.PGUSER = 'app';
      env.PGPASSWORD = password;
      env.PGDATABASE = 'app';
    }
    if (task.services.includes('minio')) {
      const user = `runner${randomSecret(4)}`;
      const password = randomSecret();
      const s3 = await session.startSidecar({
        alias: 's3',
        image: config.minioImage,
        env: { MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password },
        command: ['server', '/data'],
        tmpfs: { '/data': 512 },
        memoryMb: 512,
        pids: 256,
      });
      sidecars.push(s3);
      await this.waitFor(
        () =>
          s3.exec(['mc', 'alias', 'set', 'local', 'http://127.0.0.1:9000', user, password], 5000),
        60,
        'MinIO éphémère',
      );
      for (const bucket of task.buckets) {
        await s3.exec(['mc', 'mb', '--ignore-existing', `local/${bucket}`], 10_000);
      }
      env.S3_ENDPOINT = 'http://s3:9000';
      env.S3_REGION = 'us-east-1';
      env.S3_ACCESS_KEY = user;
      env.S3_SECRET_KEY = password;
      env.S3_FORCE_PATH_STYLE = 'true';
    }
  }

  private async waitFor(
    probe: () => Promise<ExecResult>,
    attempts: number,
    label: string,
  ): Promise<void> {
    for (let i = 0; i < attempts; i += 1) {
      const result = await probe();
      if (result.exitCode === 0) return;
      await this.sleep(500);
    }
    throw new Error(`${label} : démarrage trop long.`);
  }

  private async startMirror(session: SandboxSession, allowlist: Allowlist): Promise<Sidecar> {
    const { config } = this.deps;
    const source = await (this.deps.loadMirrorSource ?? defaultMirrorSource)();
    const path = `/tmp/mirror.${source.extension}`;
    const mirror = await session.startSidecar({
      alias: 'registry',
      image: config.mirrorImage,
      env: {
        MIRROR_UPSTREAM: config.npmUpstream,
        MIRROR_ALLOWED: JSON.stringify([...allowlist.names]),
        MIRROR_PORT: String(REGISTRY_PORT),
      },
      command: ['node', path],
      files: [{ content: source.content, path }],
      egress: true,
      user: 'node',
      memoryMb: 256,
      pids: 128,
    });
    await this.waitFor(
      () =>
        mirror.exec(
          [
            'node',
            '-e',
            `fetch("http://127.0.0.1:${String(REGISTRY_PORT)}/-/ping").then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`,
          ],
          5000,
        ),
      30,
      'Miroir npm',
    );
    return mirror;
  }

  private async runStep(
    task: RunnerChecksTask,
    session: SandboxSession,
    step: RunnerStep,
    remainingMs: number,
    allowlist: Allowlist,
    serviceEnv: Record<string, string>,
  ): Promise<RunnerStepReport> {
    const timeoutMs = Math.min(
      (step.timeoutSeconds ?? STEP_TIMEOUT_SECONDS[step.command]) * 1000,
      remainingMs,
    );
    // Le miroir n'existe que pendant l'installation : ensuite, plus aucune sortie, même filtrée.
    let mirror: Sidecar | undefined;
    let result: ExecResult;
    try {
      if (step.command === 'install') mirror = await this.startMirror(session, allowlist);
      // L'image fixe NODE_ENV=development (l'installation doit garder les dépendances de
      // développement) ; une construction Next.js sous cette valeur échoue au prérendu.
      const env = step.command === 'build' ? { ...serviceEnv, NODE_ENV: 'production' } : serviceEnv;
      result = await session.exec({ argv: stepArgv(step), env, timeoutMs });
    } catch (error) {
      return {
        ...emptyStep(step, 'failed'),
        stderr: error instanceof Error ? error.message.slice(0, 300) : 'erreur du runner',
      };
    } finally {
      if (mirror !== undefined) await mirror.stop().catch(() => undefined);
    }
    const status: RunnerStepReport['status'] = result.timedOut
      ? 'timeout'
      : result.oomKilled
        ? 'oom'
        : result.exitCode === 0
          ? 'passed'
          : 'failed';
    const reports: Record<string, unknown> = {};
    if (!session.dead) {
      for (const path of step.reports) {
        const content = await session.readFile(path, MAX_REPORT_FILE_BYTES);
        let parsed: unknown = null;
        try {
          parsed = content === null ? null : JSON.parse(content.toString('utf8'));
        } catch {
          parsed = null;
        }
        reports[path] = parsed;
      }
    }
    void task;
    return {
      command: step.command,
      ...(step.script === undefined ? {} : { script: step.script }),
      status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      reports,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Environnements de recette

  private recetteReport(
    task: RunnerRecetteStartTask | RunnerRecetteStopTask,
    startedAt: Date,
    status: RunnerRecetteReport['status'],
    fields: Partial<RunnerRecetteReport> = {},
  ): RunnerRecetteReport {
    return {
      kind: task.kind,
      taskId: task.taskId,
      missionId: task.missionId,
      status,
      projectName: task.projectName,
      refusals: [],
      startedAt: startedAt.toISOString(),
      finishedAt: this.now().toISOString(),
      ...fields,
    };
  }

  private projectOf(name: string): string {
    return `${this.deps.config.prefix}rec-${name}`;
  }

  private async startEnvironment(task: RunnerRecetteStartTask): Promise<RunnerRecetteReport> {
    const { config, driver, logger } = this.deps;
    const startedAt = this.now();
    const refuse = (refusals: RunnerRefusal[]): RunnerRecetteReport =>
      this.recetteReport(task, startedAt, 'refused', { refusals });
    const project = this.projectOf(task.projectName);
    const environments = driver.environments;

    if ((await environments.inspect(project)) !== null) {
      return refuse([
        {
          code: 'PROJECT_EXISTS',
          subject: task.projectName,
          detail: 'Un environnement porte déjà ce nom de projet.',
        },
      ]);
    }
    const precheck = precheckComposeText(task.compose);
    if (precheck !== null) return refuse([precheck]);
    const normalized = await environments.normalizeCompose(task.compose);
    if ('error' in normalized) {
      return refuse([{ code: 'COMPOSE_INVALID', subject: 'compose', detail: normalized.error }]);
    }
    const hardened = hardenCompose(normalized.config, {
      imagePrefixes: config.recetteImagePrefixes,
      entryService: task.entry.service,
    });
    if (hardened.config === undefined) return refuse(hardened.refusals);

    const ttlSeconds = Math.min(
      task.ttlSeconds ?? config.recetteTtlSeconds,
      config.recetteTtlSeconds,
    );
    const expiresAt = new Date(this.now().getTime() + ttlSeconds * 1000);
    try {
      const hostPort = await this.portLock.run(async () => {
        const port = await this.pickPort(task.port);
        if (port === null) return null;
        await environments.up({
          project,
          missionId: task.missionId,
          taskId: task.taskId,
          config: hardened.config ?? {},
          entry: task.entry,
          hostPort: port,
          expiresAtMs: expiresAt.getTime(),
          gatewayImage: config.gatewayImage,
        });
        return port;
      });
      if (hostPort === null) {
        return refuse([
          {
            code: 'PORT_UNAVAILABLE',
            subject: String(task.port ?? 'plage'),
            detail: 'Aucun port disponible pour publier cet environnement.',
          },
        ]);
      }
      const url = `http://127.0.0.1:${String(hostPort)}`;
      const ready = await this.waitReady(
        `${url}${task.readiness.path}`,
        task.readiness.timeoutSeconds,
      );
      if (!ready) {
        await environments.down(project);
        return this.recetteReport(task, startedAt, 'failed', {
          port: hostPort,
          error: "L'application n'a pas répondu avant la fin du délai.",
        });
      }
      return this.recetteReport(task, startedAt, 'running', {
        port: hostPort,
        url,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (error) {
      await environments.down(project).catch(() => undefined);
      const message = error instanceof Error ? error.message.slice(0, 400) : 'erreur inconnue';
      logger.error(
        { taskId: task.taskId, error: message },
        "Échec de démarrage de l'environnement",
      );
      return this.recetteReport(task, startedAt, 'failed', { error: message });
    }
  }

  private async pickPort(requested: number | undefined): Promise<number | null> {
    const environments = this.deps.driver.environments;
    if (requested !== undefined)
      return (await environments.portAvailable(requested)) ? requested : null;
    const { recettePortMin, recettePortMax } = this.deps.config;
    for (let port = recettePortMin; port <= recettePortMax; port += 1) {
      if (await environments.portAvailable(port)) return port;
    }
    return null;
  }

  private async waitReady(url: string, timeoutSeconds: number): Promise<boolean> {
    const deadline = this.now().getTime() + timeoutSeconds * 1000;
    while (this.now().getTime() < deadline) {
      try {
        const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        if (response.status < 500) return true;
      } catch {
        // pas encore prêt
      }
      await this.sleep(1000);
    }
    return false;
  }

  private async stopEnvironment(task: RunnerRecetteStopTask): Promise<RunnerRecetteReport> {
    const startedAt = this.now();
    const project = this.projectOf(task.projectName);
    const environments = this.deps.driver.environments;
    const info = await environments.inspect(project);
    if (info !== null && info.missionId !== task.missionId) {
      return this.recetteReport(task, startedAt, 'refused', {
        refusals: [
          {
            code: 'PROJECT_UNKNOWN',
            subject: task.projectName,
            detail: "Cet environnement n'appartient pas à la mission.",
          },
        ],
      });
    }
    await environments.down(project);
    return this.recetteReport(task, startedAt, 'stopped');
  }

  /** Détruit les environnements de recette expirés ; retourne leurs noms de projet. */
  async reapExpiredEnvironments(): Promise<string[]> {
    const environments = this.deps.driver.environments;
    const reaped: string[] = [];
    for (const env of await environments.list()) {
      if (env.expiresAtMs <= this.now().getTime()) {
        await environments.down(env.project);
        reaped.push(env.project);
        this.deps.logger.info({ project: env.project }, 'Environnement de recette expiré détruit');
      }
    }
    return reaped;
  }
}
