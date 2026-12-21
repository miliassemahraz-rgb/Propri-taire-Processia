/**
 * Plan de version d'un paquet (WP-39, ADR 0056) : ce que `processia-app update` doit faire des
 * dossiers en cours. Fichier `migration/plan.json` du paquet, authentifié par le manifeste signé.
 * L'outil est livré sans dépendance : la validation est écrite à la main et stricte.
 */

import { PLAN_FILE } from './manifest.js';

export const PLAN_PATH = PLAN_FILE;
export const SCRIPT_PATH = 'migration/migrate.sql';
export const LEGACY_SOURCE_DIR = 'previous/source';
export const ROUTER_DIR = 'router';
/** Services de l'ancienne version dans le compose parallèle (profil `legacy`). */
export const LEGACY_SERVICES = ['legacy-api', 'legacy-worker', 'legacy-web'] as const;
export const ROUTER_SERVICE = 'router';
export const LEGACY_PROFILE = 'legacy';

export type PlanMode = 'migration' | 'parallel';

export interface PlanRegistryTable {
  table: string;
  stateColumn: string;
  /** États finaux (dossier clos) : un dossier qui n'y est pas est « ouvert ». */
  finalStates: string[];
}

export interface VersionPlan {
  schema: 1;
  mode: PlanMode;
  /** Version du paquet N (point de départ) et du paquet N+1. */
  from: string;
  to: string;
  /** Versions du modèle de l'application de N et de N+1 : le plan s'applique à qui part du modèle `fromModel`. */
  fromModel: number;
  toModel: number;
  /** Script SQL (migration et valeurs par défaut) ; `null` : rien à exécuter sur les données. */
  script: { path: string; sha256: string } | null;
  /** Aiguillage : dossiers par version. Présent en mode `parallel`. */
  registry: { versionColumn: string; tables: PlanRegistryTable[] };
  workflows: { key: string; table: string | null; decision: 'migrate' | 'finish_old' }[];
}

export class PlanError extends Error {
  constructor(detail: string) {
    super(`PLAN_INVALID : ${detail}`);
    this.name = 'PlanError';
  }
}

const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const KEY = /^[a-z][a-z0-9_]*$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function ident(value: unknown, what: string): string {
  if (typeof value !== 'string' || !IDENT.test(value)) throw new PlanError(what);
  return value;
}

export function parsePlan(bytes: Buffer): VersionPlan {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new PlanError('JSON illisible');
  }
  if (!isRecord(raw) || raw['schema'] !== 1) throw new PlanError('schema');
  const mode = raw['mode'];
  if (mode !== 'migration' && mode !== 'parallel') throw new PlanError('mode');
  const from = raw['from'];
  const to = raw['to'];
  if (typeof from !== 'string' || !VERSION.test(from)) throw new PlanError('from');
  if (typeof to !== 'string' || !VERSION.test(to)) throw new PlanError('to');
  const fromModel = raw['fromModel'];
  const toModel = raw['toModel'];
  if (!Number.isInteger(fromModel) || (fromModel as number) < 1) throw new PlanError('fromModel');
  if (!Number.isInteger(toModel) || (toModel as number) <= (fromModel as number)) {
    throw new PlanError('toModel');
  }

  let script: VersionPlan['script'] = null;
  const rawScript = raw['script'];
  if (rawScript !== null) {
    if (!isRecord(rawScript) || rawScript['path'] !== SCRIPT_PATH) throw new PlanError('script');
    const sha = rawScript['sha256'];
    if (typeof sha !== 'string' || !SHA256.test(sha)) throw new PlanError('script.sha256');
    script = { path: SCRIPT_PATH, sha256: sha };
  }

  const registry = raw['registry'];
  if (!isRecord(registry) || !Array.isArray(registry['tables'])) throw new PlanError('registry');
  const tables: PlanRegistryTable[] = registry['tables'].map((item: unknown) => {
    if (!isRecord(item) || !Array.isArray(item['finalStates']))
      throw new PlanError('registry.table');
    return {
      table: ident(item['table'], 'registry.table'),
      stateColumn: ident(item['stateColumn'], 'registry.stateColumn'),
      finalStates: item['finalStates'].map((s: unknown) => {
        if (typeof s !== 'string' || !KEY.test(s)) throw new PlanError('registry.finalStates');
        return s;
      }),
    };
  });
  const versionColumn = ident(registry['versionColumn'], 'registry.versionColumn');

  if (!Array.isArray(raw['workflows'])) throw new PlanError('workflows');
  const workflows: VersionPlan['workflows'] = raw['workflows'].map((item: unknown) => {
    if (!isRecord(item)) throw new PlanError('workflows');
    const decision = item['decision'];
    if (decision !== 'migrate' && decision !== 'finish_old')
      throw new PlanError('workflows.decision');
    const key = item['key'];
    if (typeof key !== 'string' || !KEY.test(key)) throw new PlanError('workflows.key');
    const table = item['table'];
    return { key, table: table === null ? null : ident(table, 'workflows.table'), decision };
  });
  if (mode === 'parallel' && tables.length === 0) throw new PlanError('registry vide');
  return {
    schema: 1,
    mode,
    from,
    to,
    fromModel: fromModel as number,
    toModel: toModel as number,
    script,
    registry: { versionColumn, tables },
    workflows,
  };
}
