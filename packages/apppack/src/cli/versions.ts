import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LEGACY_PROFILE, PlanError, parsePlan, type VersionPlan } from '../plan.js';
import { matchVersion } from '../router/router.js';
import type { Compose } from './docker.js';
import { tail } from './docker.js';
import { CliError } from './errors.js';

/**
 * Sort des dossiers en cours lors d'une mise à jour (WP-39, ADR 0056 et 0057) : lecture du plan du
 * paquet, test du script de migration sur une COPIE de la base puis application, registre des
 * dossiers par version. Aucune donnée de dossier n'est lue, journalisée ou affichée : seulement des
 * effectifs par version et par état d'ouverture.
 */

const COPY_DB = 'app_migration_test';

export async function readVersionPlan(releaseDir: string): Promise<VersionPlan> {
  let plan: VersionPlan;
  try {
    plan = parsePlan(await readFile(join(releaseDir, 'migration', 'plan.json')));
  } catch (error) {
    if (error instanceof PlanError) throw new CliError('PLAN_INVALID', error.message);
    throw new CliError('PLAN_INVALID', 'plan illisible');
  }
  if (plan.script !== null) {
    let script: Buffer;
    try {
      script = await readFile(join(releaseDir, plan.script.path));
    } catch {
      throw new CliError('PLAN_INVALID', 'script de migration absent');
    }
    if (createHash('sha256').update(script).digest('hex') !== plan.script.sha256) {
      throw new CliError('PLAN_INVALID', 'empreinte du script');
    }
  }
  return plan;
}

const psql = (database: string, extra: string[]): string[] => [
  'exec',
  '-T',
  'postgres',
  'psql',
  '-U',
  'app',
  '-d',
  database,
  '-v',
  'ON_ERROR_STOP=1',
  ...extra,
];

async function dropCopy(compose: Compose): Promise<void> {
  await compose.run(psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${COPY_DB} WITH (FORCE)`]));
}

/** Effectifs par version et ouverture, lus dans les tables du registre (jamais le contenu des dossiers). */
export interface RegistryCount {
  version: string;
  open: number;
  closed: number;
}

export async function registryCounts(
  compose: Compose,
  plan: VersionPlan,
  database = 'app',
): Promise<RegistryCount[]> {
  const versions = new Set<string>([plan.from, plan.to]);
  const totals = new Map<string, RegistryCount>();
  for (const t of plan.registry.tables) {
    const col = plan.registry.versionColumn;
    const closed =
      t.finalStates.length === 0
        ? 'false'
        : `"${t.stateColumn}" IN (${t.finalStates.map((s) => `'${s}'`).join(', ')})`;
    // Sonde d'abord (jamais le texte d'une erreur, qui dépend de la langue de Postgres) : table
    // absente, ou sans colonne de version, signifie « aucun dossier à compter ».
    const probe = await compose.run(
      psql(database, [
        '-At',
        '-F',
        '|',
        '-c',
        `SELECT to_regclass('"${t.table}"') IS NOT NULL, EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = '${t.table}' AND column_name = '${col}' AND table_schema = ANY (current_schemas(true)))`,
      ]),
    );
    if (probe.code !== 0) throw new CliError('REGISTRY_UNREADABLE', tail(probe.stderr));
    if (probe.stdout.trim() !== 't|t') continue;
    const sql = `SELECT "${col}"::text, (${closed}), count(*) FROM "${t.table}" GROUP BY 1, 2`;
    const result = await compose.run(psql(database, ['-At', '-F', '|', '-c', sql]));
    if (result.code !== 0) throw new CliError('REGISTRY_UNREADABLE', tail(result.stderr));
    for (const line of result.stdout.split('\n')) {
      const [tag, isClosed, count] = line.split('|');
      if (tag === undefined || count === undefined || !/^\d+$/.test(count)) continue;
      const version = matchVersion(tag, [...versions]) ?? tag;
      const entry = totals.get(version) ?? { version, open: 0, closed: 0 };
      if (isClosed === 't') entry.closed += Number(count);
      else entry.open += Number(count);
      totals.set(version, entry);
    }
  }
  return [...totals.values()].sort((a, b) => (a.version < b.version ? -1 : 1));
}

export interface MigrationReport {
  /** Dossiers présents dans les tables du registre au moment du test. */
  cases: number;
}

/**
 * Teste le script sur une copie de la base (`CREATE DATABASE … TEMPLATE app`), deux fois (il doit
 * être idempotent), puis le supprime ; applique ensuite le script à la vraie base, dans une seule
 * transaction. Aucune connexion ne doit être ouverte sur `app` (les services applicatifs sont
 * arrêtés). Toute erreur annule la transaction : la base n'est jamais laissée à moitié migrée.
 */
export async function testAndApplyScript(
  compose: Compose,
  plan: VersionPlan,
  releaseDir: string,
  log: (line: string) => void,
): Promise<MigrationReport> {
  if (plan.script === null) return { cases: 0 };
  const scriptFile = join(releaseDir, plan.script.path);
  const run = (database: string): Promise<{ code: number; stderr: string }> =>
    compose.run(psql(database, ['--single-transaction', '-q', '-f', '-']), {
      stdinFile: scriptFile,
    });
  let cases = 0;
  try {
    await dropCopy(compose);
    const created = await compose.run(
      psql('postgres', ['-c', `CREATE DATABASE ${COPY_DB} TEMPLATE app`]),
    );
    if (created.code !== 0) throw new CliError('MIGRATION_COPY_FAILED', tail(created.stderr));
    cases = (await registryCounts(compose, plan, COPY_DB)).reduce(
      (n, r) => n + r.open + r.closed,
      0,
    );
    for (const pass of [1, 2]) {
      const result = await run(COPY_DB);
      if (result.code !== 0) throw new CliError('MIGRATION_TEST_FAILED', tail(result.stderr));
      log(`  script testé sur une copie (passe ${String(pass)}/2) : ${String(cases)} dossier(s)`);
    }
  } finally {
    await dropCopy(compose);
  }
  const applied = await run('app');
  if (applied.code !== 0) throw new CliError('MIGRATION_FAILED', tail(applied.stderr));
  log('  script appliqué à la base');
  return { cases };
}

// ------------------------------------------------------------------ .env : profil de l'ancienne version

/** Lit la valeur d'une variable du `.env` (ligne `CLE=valeur`) ; `undefined` si absente. */
export function envValue(text: string, key: string): string | undefined {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text);
  return match?.[1];
}

/** Remplace ou ajoute `CLE=valeur` ; le reste du fichier (secrets) n'est jamais touché ni lu. */
export function withEnvValue(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, 'm');
  if (pattern.test(text)) return text.replace(pattern, () => line);
  return `${text.endsWith('\n') || text === '' ? text : `${text}\n`}${line}\n`;
}

export function profilesWith(text: string, enable: boolean): string {
  const current = (envValue(text, 'COMPOSE_PROFILES') ?? '').split(',').filter((p) => p !== '');
  const next = current.filter((p) => p !== LEGACY_PROFILE);
  if (enable) next.push(LEGACY_PROFILE);
  return withEnvValue(text, 'COMPOSE_PROFILES', next.join(','));
}
