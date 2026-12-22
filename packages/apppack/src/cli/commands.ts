import { cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareVersions } from '../manifest.js';
import { LEGACY_SERVICES, ROUTER_SERVICE, type VersionPlan } from '../plan.js';
import { loadPublicKey } from '../sign.js';
import { extractPackage, verifyPackage, type VerifiedPackage } from '../verify.js';
import { createBackup, restoreBackup, verifyBackup, type BackupContext } from './backup.js';
import { Compose, checkDocker, tail } from './docker.js';
import { CliError } from './errors.js';
import type { Exec } from './exec.js';
import { M } from './messages.js';
import {
  profilesWith,
  readVersionPlan,
  registryCounts,
  testAndApplyScript,
  withEnvValue,
  type RegistryCount,
} from './versions.js';
import { generateEnv, parseEnvText, secretValues, writeEnvFile } from './secrets.js';
import {
  envPath,
  readState,
  requireState,
  trustedKeyPath,
  withLock,
  writeState,
  type AppState,
  type BackupRef,
  type ReleaseRef,
} from './state.js';

export interface CliDeps {
  exec: Exec;
  log: (line: string) => void;
  now: () => Date;
  /** Racine de l'outil (`bin/`, `lib/`, `platform.pub`) : source de la clé et de la copie installée. */
  toolRoot: string;
  /** Pause entre deux essais du contrôle de santé (millisecondes). */
  sleep?: (ms: number) => Promise<void>;
}

export function defaultRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env['PROCESSIA_APP_DIR'] ?? join(homedir(), 'processia-app'));
}

const STARTUP_TIMEOUT_SECONDS = 600;
const SERVICES_APP = ['web', 'worker', 'api'];
const ALL_APP_SERVICES = new Set([...SERVICES_APP, ROUTER_SERVICE, ...LEGACY_SERVICES]);

/** Services applicatifs qui existent dans la pile en cours (l'aiguillage et l'ancienne version, s'il y en a). */
async function runningAppServices(compose: Compose): Promise<string[]> {
  const present = (await compose.states())
    .map((s) => s.service)
    .filter((s) => ALL_APP_SERVICES.has(s));
  return present.length > 0 ? [...new Set(present)] : SERVICES_APP;
}

function releaseDirOf(root: string, version: string): string {
  return join(root, 'releases', version);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readSecrets(root: string): Promise<string[]> {
  try {
    return secretValues(parseEnvText(await readFile(envPath(root), 'utf8')));
  } catch {
    return [];
  }
}

function composeFor(
  deps: CliDeps,
  root: string,
  project: string,
  version: string,
  composeFile: string,
  secrets: string[],
): Compose {
  return new Compose({
    exec: deps.exec,
    root,
    project,
    releaseDir: releaseDirOf(root, version),
    composeFile,
    secrets,
  });
}

async function readComposeFile(root: string, version: string): Promise<string> {
  try {
    const manifest = JSON.parse(
      await readFile(join(releaseDirOf(root, version), 'manifest.json'), 'utf8'),
    ) as {
      compose?: { file?: string };
    };
    return manifest.compose?.file ?? 'compose.yaml';
  } catch {
    return 'compose.yaml';
  }
}

async function readToolImage(root: string, version: string): Promise<string> {
  try {
    const manifest = JSON.parse(
      await readFile(join(releaseDirOf(root, version), 'manifest.json'), 'utf8'),
    ) as {
      images?: { service: string; ref: string }[];
    };
    return manifest.images?.find((i) => i.service === 'postgres')?.ref ?? 'postgres:17';
  } catch {
    return 'postgres:17';
  }
}

/** Version du modèle de l'application installée (manifeste de la version en cours) ; `null` si illisible. */
async function readInstalledModel(root: string, version: string): Promise<number | null> {
  try {
    const manifest = JSON.parse(
      await readFile(join(releaseDirOf(root, version), 'manifest.json'), 'utf8'),
    ) as { model?: { version?: unknown } };
    const value = manifest.model?.version;
    return typeof value === 'number' ? value : null;
  } catch {
    return null;
  }
}

async function loadTrustedKey(root: string): Promise<string> {
  try {
    return await readFile(trustedKeyPath(root), 'utf8');
  } catch {
    throw new CliError('KEY_MISSING');
  }
}

/** Erreurs de vérification : code stable, message sans chemin interne. */
function asVerificationError(error: unknown): never {
  if (error instanceof CliError) throw error;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') throw new CliError(code, undefined, 3);
  throw error;
}

async function verify(deps: CliDeps, file: string, keyPem: string): Promise<VerifiedPackage> {
  deps.log(M.stepVerify);
  try {
    const verified = await verifyPackage(file, keyPem);
    deps.log(
      `  paquet ${verified.manifest.app.slug} ${verified.manifest.app.version}, ${verified.manifest.files.length} fichiers, signature valide (clé ${verified.keyId.slice(0, 16)})`,
    );
    return verified;
  } catch (error) {
    return asVerificationError(error);
  }
}

async function loadImages(
  deps: CliDeps,
  releaseDir: string,
  verified: VerifiedPackage,
): Promise<void> {
  if (verified.manifest.images.length === 0) return;
  deps.log(M.stepImages);
  const result = await deps.exec('docker', [
    'load',
    '-i',
    join(releaseDir, 'images', 'images.tar'),
  ]);
  if (result.code !== 0) throw new CliError('IMAGES_FAILED', tail(result.stderr));
}

/** Santé : tous les services tournent, et l'API répond avec la base, le stockage et la bonne version. */
async function checkHealth(
  deps: CliDeps,
  compose: Compose,
  expectedVersion: string,
): Promise<void> {
  deps.log(M.stepHealth);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const probe =
    "fetch('http://localhost:53001/health').then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(()=>process.exit(1))";
  let last = 'pas de réponse';
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const states = await compose.states();
    const bad = states.filter(
      (s) => s.state !== 'running' || (s.health !== '' && s.health !== 'healthy'),
    );
    if (states.length > 0 && bad.length === 0) {
      const result = await compose.run(['exec', '-T', 'api', 'node', '-e', probe]);
      try {
        const body = JSON.parse(result.stdout.trim().split('\n').pop() ?? '') as {
          db?: string;
          s3?: string;
          version?: string;
        };
        if (
          result.code === 0 &&
          body.db === 'ok' &&
          body.s3 === 'ok' &&
          body.version === expectedVersion
        )
          return;
        last = `db=${body.db ?? '?'} s3=${body.s3 ?? '?'} version=${body.version ?? '?'}`;
      } catch {
        last = 'réponse illisible';
      }
    } else {
      last =
        bad
          .map((s) => `${s.service}:${s.state}${s.health === '' ? '' : `/${s.health}`}`)
          .join(' ') || 'aucun service';
    }
    await sleep(2000);
  }
  throw new CliError('HEALTH_FAILED', last);
}

async function installTool(root: string, releaseDir: string, keyPem: string): Promise<void> {
  const target = join(root, 'tool');
  await mkdir(target, { recursive: true });
  for (const part of ['bin', 'lib']) {
    await rm(join(target, part), { recursive: true, force: true });
    await cp(join(releaseDir, 'tool', part), join(target, part), { recursive: true });
  }
  await writeFile(join(target, 'platform.pub'), keyPem, { mode: 0o644 });
}

export interface InstallOptions {
  packageFile: string;
  dir: string;
  publicKeyFile?: string;
  project?: string;
  webPort: number;
  webBind: string;
  adminEmail?: string;
  publicUrl?: string;
  smtpHost?: string;
  smtpPort: number;
  mailpit: boolean;
}

export async function install(deps: CliDeps, options: InstallOptions): Promise<AppState> {
  const root = resolve(options.dir);
  deps.log(M.stepPrereq);
  await checkDocker(deps.exec);
  const keyFile = options.publicKeyFile ?? join(deps.toolRoot, 'platform.pub');
  let keyPem: string;
  try {
    keyPem = await readFile(keyFile, 'utf8');
    loadPublicKey(keyPem);
  } catch {
    throw new CliError('KEY_MISSING');
  }
  if ((await readState(root)) !== null) throw new CliError('ALREADY_INSTALLED');

  return withLock(root, async () => {
    const verified = await verify(deps, options.packageFile, keyPem);
    const { manifest } = verified;
    const version = manifest.app.version;
    const releaseDir = releaseDirOf(root, version);
    deps.log(M.stepExtract);
    // Reste d'une installation interrompue (aucun état écrit) : ce dossier est le nôtre.
    await rm(releaseDir, { recursive: true, force: true });
    try {
      await extractPackage(options.packageFile, keyPem, releaseDir);
    } catch (error) {
      return asVerificationError(error);
    }

    deps.log(M.stepSecrets);
    if (!(await exists(envPath(root)))) {
      const webPort = options.webPort;
      await writeEnvFile(
        envPath(root),
        generateEnv({
          appName: manifest.app.name,
          adminEmail: options.adminEmail ?? `admin@${manifest.app.slug}.local`,
          webPort,
          webBind: options.webBind,
          publicUrl: options.publicUrl ?? `http://localhost:${webPort}`,
          smtpHost: options.smtpHost ?? null,
          smtpPort: options.smtpPort,
          mailpit: options.smtpHost === undefined && options.mailpit,
        }),
      );
    }
    const env = parseEnvText(await readFile(envPath(root), 'utf8'));
    const secrets = secretValues(env);
    await mkdir(join(root, '.processia'), { recursive: true, mode: 0o700 });
    await writeFile(trustedKeyPath(root), keyPem, { mode: 0o644 });
    await installTool(root, releaseDir, keyPem);

    const project = options.project ?? manifest.compose.project;
    const compose = composeFor(deps, root, project, version, manifest.compose.file, secrets);
    try {
      await loadImages(deps, releaseDir, verified);
      deps.log(M.stepStart);
      await compose.up(STARTUP_TIMEOUT_SECONDS);
      await checkHealth(deps, compose, version);
    } catch (error) {
      await compose.down();
      throw error;
    }

    const installedAt = deps.now().toISOString();
    const state: AppState = {
      schema: 1,
      app: { slug: manifest.app.slug, name: manifest.app.name },
      project,
      trustedKeyId: verified.keyId,
      current: { version, dir: join('releases', version), installedAt },
      previous: null,
      backups: [],
      lastOperation: { kind: 'install', at: installedAt, outcome: 'ok', version },
      webPort: Number.parseInt(env['WEB_HOST_PORT'] ?? '53000', 10),
    };
    await writeState(root, state);
    deps.log(`Application installée : version ${version}.`);
    deps.log(`  Adresse : ${env['WEB_PUBLIC_URL'] ?? ''}`);
    deps.log(
      `  Administrateur : ${env['BOOTSTRAP_ADMIN_EMAIL'] ?? ''} (mot de passe initial : variable BOOTSTRAP_ADMIN_PASSWORD de ${envPath(root)}, à changer dès la première connexion)`,
    );
    deps.log(`  Commande : ${join(root, 'tool', 'bin', 'processia-app')} --dir ${root} status`);
    return state;
  });
}

export interface UpdateOptions {
  packageFile: string;
  dir: string;
  allowDowngrade: boolean;
  /** Accepte un modèle plus récent sans plan de migration (dossiers en cours non migrés). */
  allowModelJump?: boolean;
}

export async function update(deps: CliDeps, options: UpdateOptions): Promise<AppState> {
  const root = resolve(options.dir);
  const state = await requireState(root);
  deps.log(M.stepPrereq);
  await checkDocker(deps.exec);
  const keyPem = await loadTrustedKey(root);

  return withLock(root, async () => {
    const verified = await verify(deps, options.packageFile, keyPem);
    const { manifest } = verified;
    if (verified.keyId !== state.trustedKeyId) throw new CliError('KEY_MISMATCH', undefined, 3);
    if (manifest.app.slug !== state.app.slug) throw new CliError('WRONG_APP');
    const newVersion = manifest.app.version;
    // Tant que l'ancienne version termine ses dossiers (versions parallèles), une autre mise à jour
    // les laisserait sans application : il faut d'abord retirer cette version.
    if (state.legacy !== undefined && state.legacy !== null) {
      throw new CliError('LEGACY_STILL_ACTIVE', state.legacy.version);
    }
    if (!options.allowDowngrade && compareVersions(newVersion, state.current.version) <= 0) {
      throw new CliError('NOT_NEWER');
    }
    const secrets = await readSecrets(root);
    const oldVersion = state.current.version;
    const oldCompose = composeFor(
      deps,
      root,
      state.project,
      oldVersion,
      await readComposeFile(root, oldVersion),
      secrets,
    );

    const newDir = releaseDirOf(root, newVersion);
    if (newVersion === oldVersion) throw new CliError('NOT_NEWER');
    deps.log(M.stepExtract);
    // Extraction dans un dossier de préparation : un dossier de version existant (la version
    // précédente de l'état, par exemple) n'est remplacé qu'une fois le nouveau paquet extrait et
    // revérifié ; un échec le laisse intact.
    const incoming = join(root, 'releases', `.incoming-${newVersion}`);
    await rm(incoming, { recursive: true, force: true });
    try {
      await extractPackage(options.packageFile, keyPem, incoming);
    } catch (error) {
      await rm(incoming, { recursive: true, force: true });
      return asVerificationError(error);
    }
    await rm(newDir, { recursive: true, force: true });
    await rename(incoming, newDir);
    const newCompose = composeFor(
      deps,
      root,
      state.project,
      newVersion,
      manifest.compose.file,
      secrets,
    );
    // Sort des dossiers en cours (WP-39). Le plan est celui du paquet signé. Il s'applique à qui part
    // du modèle `fromModel` (en versions parallèles, de la version exacte `from`, dont le code est
    // embarqué). Un paquet du même modèle que l'installé (reconstruction) n'a rien à migrer. Un paquet
    // d'un modèle plus récent sans plan est refusé : les dossiers en cours ne seraient pas migrés.
    const installedModel = await readInstalledModel(root, oldVersion);
    let plan: VersionPlan | null = null;
    let planIgnored: VersionPlan | null = null;
    try {
      if (manifest.migration.strategy !== 'on-start') {
        const candidate = await readVersionPlan(newDir);
        if (candidate.to !== newVersion || candidate.toModel !== manifest.model.version) {
          throw new CliError('PLAN_INVALID', 'version cible');
        }
        if ((candidate.mode === 'parallel') !== (manifest.migration.strategy === 'parallel')) {
          throw new CliError('PLAN_INVALID', 'mode');
        }
        if (installedModel === manifest.model.version) {
          planIgnored = candidate;
        } else if (
          installedModel !== candidate.fromModel ||
          (candidate.mode === 'parallel' && candidate.from !== oldVersion)
        ) {
          throw new CliError('PLAN_BASE_MISMATCH', `${candidate.from} -> ${candidate.to}`);
        } else {
          plan = candidate;
        }
      } else if (
        installedModel !== null &&
        manifest.model.version > installedModel &&
        !options.allowModelJump
      ) {
        throw new CliError(
          'MIGRATION_MISSING',
          `${String(installedModel)} -> ${String(manifest.model.version)}`,
        );
      }
    } catch (error) {
      await rm(newDir, { recursive: true, force: true });
      throw error;
    }
    await loadImages(deps, newDir, verified);

    const backupCtx = (compose: Compose): BackupContext => ({
      exec: deps.exec,
      root,
      project: state.project,
      compose,
      toolImage: manifest.images.find((i) => i.service === 'postgres')?.ref ?? 'postgres:17',
      secrets,
      now: deps.now,
    });

    // Étape sans retour : on n'arrête l'ancienne version qu'après avoir tout vérifié.
    let step = 'quiesce';
    let backup: BackupRef | null = null;
    let envBefore: string | null = null;
    try {
      deps.log(M.stepQuiesce);
      await oldCompose.stop(await runningAppServices(oldCompose));
      step = 'backup';
      deps.log(M.stepBackup);
      backup = await createBackup(backupCtx(oldCompose), oldVersion, 'update');
      state.backups.push(backup);
      await writeState(root, state);
      deps.log(`  sauvegarde ${backup.id}`);

      deps.log(M.stepSwitch);
      if (plan === null) {
        step = 'start';
        if (planIgnored !== null) {
          // Reconstruction du modèle déjà installé : pas de migration, et l'ancienne version n'est plus servie.
          envBefore = await readFile(envPath(root), 'utf8');
          await writeFile(
            envPath(root),
            withEnvValue(profilesWith(envBefore, false), 'ROUTER_LEGACY_URL', ''),
            { mode: 0o600 },
          );
        }
        await newCompose.up(STARTUP_TIMEOUT_SECONDS);
      } else {
        // Ordre : données communes seules, schéma de la nouvelle version, script sur une copie
        // puis sur la base, et seulement alors les applications (aucune ne voit un état à moitié migré).
        envBefore = await readFile(envPath(root), 'utf8');
        let envText = profilesWith(envBefore, plan.mode === 'parallel');
        if (plan.mode === 'parallel') envText = envText.replace(/^ROUTER_LEGACY_URL=.*\n?/m, '');
        await writeFile(envPath(root), envText, { mode: 0o600 });
        step = 'infra';
        await newCompose.up(STARTUP_TIMEOUT_SECONDS, ['postgres', 'minio-init']);
        step = 'schema';
        deps.log(M.stepSchema);
        await newCompose.runOk(
          ['run', '--rm', '--no-deps', '-T', 'api', 'node', 'dist/cli/migrate.js'],
          'SCHEMA_FAILED',
        );
        if (plan.script !== null) {
          step = 'migration';
          deps.log(M.stepMigration);
          await testAndApplyScript(newCompose, plan, newDir, deps.log);
        }
        step = 'start';
        await newCompose.up(STARTUP_TIMEOUT_SECONDS);
      }
      step = 'health';
      await checkHealth(deps, newCompose, newVersion);
    } catch (error) {
      const failure =
        error instanceof CliError ? error : new CliError('START_FAILED', 'erreur inattendue');
      deps.log(
        `ÉCHEC à l'étape « ${step} » (${failure.code}) : retour à la version ${oldVersion}.`,
      );
      if (failure.detail !== undefined) deps.log(failure.detail);
      // Le `.env` (profils, aiguillage) redevient celui de l'ancienne version avant sa relance.
      if (envBefore !== null) await writeFile(envPath(root), envBefore, { mode: 0o600 });
      await recoverAfterFailure(deps, {
        kind: 'update',
        root,
        state,
        step,
        failure,
        backup,
        oldCompose,
        newCompose,
        backupCtx: backupCtx(oldCompose),
        oldVersion,
        newVersion,
      });
      throw new CliError(failure.code, failure.detail, 1);
    }

    const at = deps.now().toISOString();
    const next: AppState = {
      ...state,
      current: { version: newVersion, dir: join('releases', newVersion), installedAt: at },
      previous: state.current,
      lastOperation: { kind: 'update', at, outcome: 'ok', version: newVersion },
      legacy: plan?.mode === 'parallel' ? { version: oldVersion, since: at } : null,
    };
    await installTool(root, newDir, keyPem);
    await writeState(root, next);
    deps.log(
      `Mise à jour terminée : version ${newVersion} (précédente : ${oldVersion}, sauvegarde ${backup?.id ?? '-'}).`,
    );
    return next;
  });
}

interface RecoverInput {
  kind: 'update' | 'rollback';
  root: string;
  state: AppState;
  step: string;
  failure: CliError;
  backup: BackupRef | null;
  oldCompose: Compose;
  newCompose: Compose;
  backupCtx: BackupContext;
  oldVersion: string;
  newVersion: string;
}

/** Remet l'ancienne version en service : arrêt de la nouvelle, restauration, redémarrage. */
async function recoverAfterFailure(deps: CliDeps, input: RecoverInput): Promise<void> {
  const { root, state, failure, oldCompose, newCompose } = input;
  const record = (outcome: 'failed_restored' | 'failed'): Promise<void> =>
    writeState(root, {
      ...state,
      lastOperation: {
        kind: input.kind,
        at: deps.now().toISOString(),
        outcome,
        version: input.newVersion,
        step: input.step,
        code: failure.code,
      },
    });
  try {
    if (input.backup === null) {
      // Échec avant la sauvegarde : rien n'a changé dans les données, on relance l'ancienne version.
      deps.log(M.stepRestart);
      await oldCompose.up(STARTUP_TIMEOUT_SECONDS);
    } else {
      deps.log(M.stepRestore);
      await newCompose.down();
      await restoreBackup(input.backupCtx, input.backup);
      deps.log(M.stepRestart);
      await oldCompose.up(STARTUP_TIMEOUT_SECONDS);
    }
    await checkHealth(deps, oldCompose, input.oldVersion);
    await record('failed_restored');
    deps.log(`Ancienne version ${input.oldVersion} restaurée et en bonne santé.`);
  } catch (error) {
    await record('failed');
    const detail = error instanceof CliError ? error.detail : undefined;
    if (detail !== undefined) deps.log(detail);
    deps.log(
      `ERREUR RESTORE_FAILED : la restauration automatique a échoué.${input.backup === null ? '' : ` Sauvegarde conservée : ${join(root, input.backup.dir)}`}`,
    );
    throw new CliError('RESTORE_FAILED', undefined, 2);
  }
}

export interface RollbackOptions {
  dir: string;
  yes: boolean;
}

export async function rollback(deps: CliDeps, options: RollbackOptions): Promise<AppState> {
  const root = resolve(options.dir);
  const state = await requireState(root);
  if (state.previous === null) throw new CliError('NO_PREVIOUS');
  if (!options.yes) throw new CliError('CONFIRM_REQUIRED');
  deps.log(M.stepPrereq);
  await checkDocker(deps.exec);
  const previous = state.previous;
  const target = [...state.backups]
    .reverse()
    .find((b) => b.reason === 'update' && b.version === previous.version);
  if (target === undefined) throw new CliError('NO_BACKUP');

  return withLock(root, async () => {
    const secrets = await readSecrets(root);
    const currentCompose = composeFor(
      deps,
      root,
      state.project,
      state.current.version,
      await readComposeFile(root, state.current.version),
      secrets,
    );
    const prevCompose = composeFor(
      deps,
      root,
      state.project,
      previous.version,
      await readComposeFile(root, previous.version),
      secrets,
    );
    const ctx = (compose: Compose): BackupContext => ({
      exec: deps.exec,
      root,
      project: state.project,
      compose,
      toolImage: 'postgres:17',
      secrets,
      now: deps.now,
    });
    const toolImage = await readToolImage(root, state.current.version);
    const backupCtx = { ...ctx(currentCompose), toolImage };

    // Filet de sécurité : l'état actuel est sauvegardé avant d'être remplacé ; il est inscrit dans
    // l'état tout de suite, pour qu'un échec ultérieur le retrouve.
    // La sauvegarde cible est vérifiée avant d'arrêter quoi que ce soit.
    await verifyBackup(root, target);
    let step = 'quiesce';
    let safety: BackupRef | null = null;
    try {
      deps.log(M.stepQuiesce);
      await currentCompose.stop(await runningAppServices(currentCompose));
      step = 'backup';
      deps.log(M.stepBackup);
      safety = await createBackup(backupCtx, state.current.version, 'rollback');
      state.backups.push(safety);
      await writeState(root, state);
      deps.log(`  sauvegarde ${safety.id}`);

      step = 'restore';
      deps.log(M.stepRestore);
      await currentCompose.down();
      await restoreBackup({ ...backupCtx, compose: prevCompose }, target);
      step = 'start';
      deps.log(M.stepRestart);
      await prevCompose.up(STARTUP_TIMEOUT_SECONDS);
      step = 'health';
      await checkHealth(deps, prevCompose, previous.version);
    } catch (error) {
      const failure =
        error instanceof CliError ? error : new CliError('START_FAILED', 'erreur inattendue');
      deps.log(
        `ÉCHEC à l'étape « ${step} » (${failure.code}) : retour à la version ${state.current.version}.`,
      );
      if (failure.detail !== undefined) deps.log(failure.detail);
      await recoverAfterFailure(deps, {
        kind: 'rollback',
        root,
        state,
        step,
        failure,
        backup: safety,
        oldCompose: currentCompose,
        newCompose: prevCompose,
        backupCtx,
        oldVersion: state.current.version,
        newVersion: previous.version,
      });
      throw new CliError(failure.code, failure.detail, 1);
    }

    const at = deps.now().toISOString();
    const next: AppState = {
      ...state,
      current: { ...previous, installedAt: at },
      previous: null,
      lastOperation: { kind: 'rollback', at, outcome: 'ok', version: previous.version },
      legacy: null,
    };
    // Le retour à la version précédente n'a plus d'ancienne version à servir : profil retiré du `.env`.
    await writeFile(envPath(root), profilesWith(await readFile(envPath(root), 'utf8'), false), {
      mode: 0o600,
    });
    await installTool(root, releaseDirOf(root, previous.version), await loadTrustedKey(root));
    await writeState(root, next);
    deps.log(
      `Retour à la version ${previous.version} terminé (état précédent conservé : ${safety?.id ?? '-'}).`,
    );
    return next;
  });
}

export async function backup(deps: CliDeps, options: { dir: string }): Promise<BackupRef> {
  const root = resolve(options.dir);
  const state = await requireState(root);
  await checkDocker(deps.exec);
  return withLock(root, async () => {
    const secrets = await readSecrets(root);
    const version = state.current.version;
    const compose = composeFor(
      deps,
      root,
      state.project,
      version,
      await readComposeFile(root, version),
      secrets,
    );
    const states = await compose.states();
    if (!states.some((s) => s.service === 'postgres' && s.state === 'running')) {
      throw new CliError(
        'START_FAILED',
        'PostgreSQL ne tourne pas : démarrez l’application avant la sauvegarde.',
      );
    }
    deps.log(M.stepBackup);
    const ref = await createBackup(
      {
        exec: deps.exec,
        root,
        project: state.project,
        compose,
        toolImage: await readToolImage(root, version),
        secrets,
        now: deps.now,
      },
      version,
      'manual',
    );
    state.backups.push(ref);
    state.lastOperation = { kind: 'backup', at: ref.createdAt, outcome: 'ok', version };
    await writeState(root, state);
    deps.log(`Sauvegarde ${ref.id} créée dans ${join(root, ref.dir)}.`);
    return ref;
  });
}

export interface StatusReport {
  app: string;
  project: string;
  version: string;
  previousVersion: string | null;
  installedAt: string;
  webPort: number;
  services: { service: string; state: string; health: string }[];
  backups: { id: string; version: string; reason: string; createdAt: string }[];
  lastOperation: AppState['lastOperation'];
  /** Versions parallèles : ancienne version en fin de vie et dossiers par version. */
  legacyVersion: string | null;
  cases: RegistryCount[];
}

export async function status(
  deps: CliDeps,
  options: { dir: string; json: boolean },
): Promise<StatusReport> {
  const root = resolve(options.dir);
  const state = await requireState(root);
  const secrets = await readSecrets(root);
  let services: StatusReport['services'] = [];
  try {
    await checkDocker(deps.exec);
    services = await composeFor(
      deps,
      root,
      state.project,
      state.current.version,
      await readComposeFile(root, state.current.version),
      secrets,
    ).states();
  } catch {
    // Docker injoignable : l'état enregistré reste affiché.
  }
  const report: StatusReport = {
    app: state.app.name,
    project: state.project,
    version: state.current.version,
    previousVersion: state.previous?.version ?? null,
    installedAt: state.current.installedAt,
    webPort: state.webPort,
    services,
    backups: state.backups.map((b) => ({
      id: b.id,
      version: b.version,
      reason: b.reason,
      createdAt: b.createdAt,
    })),
    lastOperation: state.lastOperation,
    legacyVersion: state.legacy?.version ?? null,
    cases: [],
  };
  if (
    state.legacy !== undefined &&
    state.legacy !== null &&
    services.some((s) => s.service === 'postgres' && s.state === 'running')
  ) {
    try {
      const plan = await readVersionPlan(releaseDirOf(root, state.current.version));
      report.cases = await registryCounts(
        composeFor(
          deps,
          root,
          state.project,
          state.current.version,
          await readComposeFile(root, state.current.version),
          secrets,
        ),
        plan,
      );
    } catch {
      // Effectifs indisponibles : le reste de l'état reste affiché.
    }
  }
  if (options.json) {
    deps.log(JSON.stringify(report, null, 2));
  } else {
    deps.log(
      `${report.app} : version ${report.version}${report.previousVersion === null ? '' : ` (précédente ${report.previousVersion})`}`,
    );
    deps.log(`  projet Docker ${report.project}, port web ${report.webPort}`);
    if (services.length === 0) deps.log('  services : aucun conteneur (ou Docker injoignable)');
    for (const s of services)
      deps.log(`  ${s.service.padEnd(12)} ${s.state}${s.health === '' ? '' : ` (${s.health})`}`);
    deps.log(
      `  sauvegardes : ${report.backups.length}${report.backups.length === 0 ? '' : `, dernière ${report.backups[report.backups.length - 1]?.id}`}`,
    );
    if (report.legacyVersion !== null) {
      deps.log(
        `  versions parallèles : l'ancienne version ${report.legacyVersion} termine ses dossiers`,
      );
      for (const c of report.cases)
        deps.log(
          `    version ${c.version} : ${String(c.open)} dossier(s) ouvert(s), ${String(c.closed)} clos`,
        );
    }
    if (report.lastOperation !== null) {
      const op = report.lastOperation;
      deps.log(
        `  dernière opération : ${op.kind} ${op.outcome}${op.step === undefined ? '' : ` (étape ${op.step}, ${op.code ?? ''})`} le ${op.at}`,
      );
    }
  }
  return report;
}

export interface RetireOptions {
  dir: string;
  version: string;
  yes: boolean;
}

/**
 * Retire l'ancienne version des versions parallèles (WP-39) : refuse tant qu'un dossier reste ouvert
 * sur elle, sauvegarde, arrête ses services, retire son profil et sa route. Les dossiers clos
 * gardent leur étiquette : la nouvelle version les affiche en lecture.
 */
export async function retire(deps: CliDeps, options: RetireOptions): Promise<AppState> {
  const root = resolve(options.dir);
  const state = await requireState(root);
  if (state.legacy === undefined || state.legacy === null) throw new CliError('NO_LEGACY');
  if (state.legacy.version !== options.version) throw new CliError('LEGACY_VERSION_MISMATCH');
  if (!options.yes) throw new CliError('CONFIRM_REQUIRED_RETIRE');
  await checkDocker(deps.exec);
  return withLock(root, async () => {
    const secrets = await readSecrets(root);
    const version = state.current.version;
    const compose = composeFor(
      deps,
      root,
      state.project,
      version,
      await readComposeFile(root, version),
      secrets,
    );
    const states = await compose.states();
    if (!states.some((s) => s.service === 'postgres' && s.state === 'running')) {
      throw new CliError('START_FAILED', 'PostgreSQL ne tourne pas : démarrez l’application.');
    }
    const plan = await readVersionPlan(releaseDirOf(root, version));
    const counts = await registryCounts(compose, plan);
    const open = counts.find((c) => c.version === options.version)?.open ?? 0;
    if (open > 0) {
      throw new CliError(
        'OPEN_CASES_REMAIN',
        `${String(open)} dossier(s) ouvert(s) sur la version ${options.version}`,
      );
    }
    deps.log(M.stepRetire);
    deps.log(M.stepBackup);
    const ref = await createBackup(
      {
        exec: deps.exec,
        root,
        project: state.project,
        compose,
        toolImage: await readToolImage(root, version),
        secrets,
        now: deps.now,
      },
      version,
      'retire',
    );
    state.backups.push(ref);
    await writeState(root, state);
    const envBefore = await readFile(envPath(root), 'utf8');
    try {
      // Arrêt et suppression AVANT de désactiver le profil, puis vérification qu'aucun conteneur
      // `legacy-*` ne subsiste : l'état n'est écrit qu'ensuite.
      await compose.runOk(['stop', ...LEGACY_SERVICES], 'LEGACY_STOP_FAILED');
      await compose.runOk(['rm', '-sf', ...LEGACY_SERVICES], 'LEGACY_STOP_FAILED');
      const remaining = (await compose.states()).filter((s) => s.service.startsWith('legacy-'));
      if (remaining.length > 0) {
        throw new CliError('LEGACY_STOP_FAILED', remaining.map((s) => s.service).join(', '));
      }
      await writeFile(
        envPath(root),
        withEnvValue(profilesWith(envBefore, false), 'ROUTER_LEGACY_URL', ''),
        { mode: 0o600 },
      );
      await compose.up(STARTUP_TIMEOUT_SECONDS, [ROUTER_SERVICE]);
      await checkHealth(deps, compose, version);
    } catch (error) {
      await writeFile(envPath(root), envBefore, { mode: 0o600 });
      await compose.run(['up', '-d', '--wait', '--wait-timeout', '120']);
      throw error instanceof CliError ? error : new CliError('START_FAILED', 'erreur inattendue');
    }
    const at = deps.now().toISOString();
    const next: AppState = {
      ...state,
      legacy: null,
      retired: [...(state.retired ?? []), options.version],
      lastOperation: { kind: 'retire', at, outcome: 'ok', version: options.version },
    };
    await writeState(root, next);
    deps.log(`Version ${options.version} retirée (sauvegarde ${ref.id}).`);
    return next;
  });
}

export type { ReleaseRef };
