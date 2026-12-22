import { z } from 'zod';
import { diffAppModel } from './ops/diff.js';
import type { AppModel } from './schema/app-model.js';
import type { AppEntity, AppWorkflow } from './schema/elements.js';

/**
 * Versions de l'application, migration et fin sur l'ancienne version (WP-39, ADR 0056).
 *
 * `migration.map` est la correspondance entre les états (et les champs) des dossiers de la version
 * N et ceux de la version N+1. Elle est PROPOSÉE à partir de la différence des deux modèles
 * (`diffAppModel`), MODIFIÉE puis VALIDÉE par le consultant : aucune décision n'est prise sans lui.
 * Le script SQL de migration en est une projection déterministe (`generateMigrationScript`) ; il est
 * ensuite testé sur une copie des données avant d'être appliqué.
 *
 * Fonctions pures, sans accès à une base : le test d'exécution est dans l'API et dans `processia-app`.
 */

export const VERSION_DECISIONS = ['migrate', 'finish_old'] as const;
export type VersionDecision = (typeof VERSION_DECISIONS)[number];

/** Identifiant SQL minuscule : nom de table ou de colonne (jamais d'autre forme). */
export const SQL_IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const KEY = /^[a-z][a-z0-9_]*$/;
const SQL_VERSION = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/;

export const StateMappingSchema = z.strictObject({
  /** État de la version N. */
  from: z.string().regex(KEY),
  /** État correspondant dans la version N+1 ; `null` : à choisir par le consultant. */
  to: z.string().regex(KEY).nullable(),
  /** `same` : même clé ; `proposed` : déduit de la différence ; `manual` : choisi ou corrigé. */
  origin: z.enum(['same', 'proposed', 'manual']),
});
export type StateMapping = z.infer<typeof StateMappingSchema>;

export const FieldMappingSchema = z.strictObject({
  entityKey: z.string().regex(KEY),
  /** Table de l'objet (colonne portant la clé du champ) ; `null` : à choisir. */
  table: z.string().regex(SQL_IDENTIFIER).nullable(),
  from: z.string().regex(KEY),
  to: z.string().regex(KEY),
  origin: z.enum(['proposed', 'manual']),
});
export type FieldMapping = z.infer<typeof FieldMappingSchema>;

export const WorkflowMigrationSchema = z.strictObject({
  workflowId: z.string().min(1),
  workflowKey: z.string().regex(KEY),
  workflowLabel: z.string(),
  entityKey: z.string().regex(KEY),
  /** Choix du consultant pour ce circuit (PO-320) : migration ou fin sur l'ancienne version. */
  decision: z.enum(VERSION_DECISIONS),
  /** Table des dossiers ; `null` : à choisir (le code généré donne le nom, pas le modèle). */
  table: z.string().regex(SQL_IDENTIFIER).nullable(),
  stateColumn: z.string().regex(SQL_IDENTIFIER),
  /** Le circuit n'existe plus dans la version N+1 : seule la fin sur l'ancienne version est possible. */
  removed: z.boolean(),
  states: z.array(StateMappingSchema),
  /** États finaux de la version N (un dossier qui y est est clos). */
  finalStates: z.array(z.string().regex(KEY)),
  /** États ajoutés par la version N+1 (information). */
  addedStates: z.array(z.string().regex(KEY)),
});
export type WorkflowMigration = z.infer<typeof WorkflowMigrationSchema>;

export const MigrationMapSchema = z.strictObject({
  schema: z.literal(1),
  fromModelVersion: z.number().int().positive(),
  toModelVersion: z.number().int().positive(),
  workflows: z.array(WorkflowMigrationSchema),
  fields: z.array(FieldMappingSchema),
});
export type MigrationMap = z.infer<typeof MigrationMapSchema>;

/** Table du code généré (lue dans les migrations de la source) : aide à choisir `table`. */
export interface TableCandidate {
  name: string;
  columns: string[];
}

export type MigrationIssueCode =
  | 'TABLE_MISSING'
  | 'TABLE_UNKNOWN'
  | 'STATE_UNMAPPED'
  | 'STATE_TARGET_UNKNOWN'
  | 'WORKFLOW_REMOVED'
  | 'WORKFLOW_UNKNOWN'
  | 'WORKFLOW_MISSING'
  | 'TABLE_SHARED_DECISIONS'
  | 'STATE_DUPLICATE'
  | 'FIELD_TABLE_MISSING'
  | 'FIELD_UNKNOWN'
  | 'COLUMN_UNKNOWN'
  | 'TABLE_STATE_SHARED'
  | 'MAPPING_NOT_IDEMPOTENT'
  | 'NO_WORKFLOW';

export interface MigrationIssue {
  code: MigrationIssueCode;
  workflowKey?: string;
  state?: string;
  field?: string;
}

// ------------------------------------------------------------------ proposition

const tokens = (text: string): string[] =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1)
    .map((t) => t.replace(/(ies)$/, 'y').replace(/(s|x)$/, ''));

/**
 * Table la plus probable pour un circuit : celle qui porte une colonne d'état et dont le nom
 * partage un mot avec la clé de l'objet ou du circuit. Une seule candidate ou aucune ambiguïté ;
 * sinon `null` et le consultant choisit.
 */
export function guessTable(
  keys: readonly string[],
  tables: readonly TableCandidate[],
  stateColumn: string,
): string | null {
  const wanted = new Set(keys.flatMap(tokens));
  const withState = tables.filter((t) => t.columns.includes(stateColumn));
  const scored = withState
    .map((t) => ({ name: t.name, score: tokens(t.name).filter((x) => wanted.has(x)).length }))
    .filter((t) => t.score > 0)
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1));
  if (scored.length === 0) return null;
  const best = scored[0];
  if (best === undefined) return null;
  if (scored.length > 1 && scored[1]?.score === best.score) return null;
  return best.name;
}

const workflowsOf = (model: AppModel): AppWorkflow[] =>
  Object.values(model.elements)
    .filter((e): e is AppWorkflow => e.kind === 'app_workflow')
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));

const entityOf = (model: AppModel, id: string): AppEntity | undefined => {
  const e = model.elements[id];
  return e?.kind === 'app_entity' ? e : undefined;
};

/** Cible probable d'un état disparu : même libellé, sinon mêmes éléments du TO-BE. */
function guessTarget(
  state: AppWorkflow['states'][number],
  after: AppWorkflow,
  taken: ReadonlySet<string>,
): string | null {
  const label = state.label.trim().toLowerCase();
  const byLabel = after.states.filter(
    (s) => !taken.has(s.key) && s.label.trim().toLowerCase() === label,
  );
  if (byLabel.length === 1 && byLabel[0] !== undefined) return byLabel[0].key;
  const from = new Set(state.fromIds ?? []);
  if (from.size > 0) {
    const byFrom = after.states.filter(
      (s) => !taken.has(s.key) && (s.fromIds ?? []).some((id) => from.has(id)),
    );
    if (byFrom.length === 1 && byFrom[0] !== undefined) return byFrom[0].key;
  }
  return null;
}

/**
 * Propose la correspondance entre la version N (`from`) et la version N+1 (`to`) du modèle de
 * l'application : un circuit par circuit de la version N, états de même clé reconduits, états
 * disparus rapprochés par libellé ou par éléments du TO-BE, champs renommés détectés par la
 * différence (un champ disparu et un champ ajouté de même type dans le même objet). Le choix par
 * défaut est la migration, sauf pour un circuit disparu.
 */
export function proposeMigrationMap(
  from: AppModel,
  to: AppModel,
  options: { tables?: readonly TableCandidate[]; stateColumn?: string } = {},
): MigrationMap {
  const stateColumn = options.stateColumn ?? 'state';
  const tables = options.tables ?? [];
  const diff = diffAppModel(from, to);
  const workflows: WorkflowMigration[] = [];

  for (const before of workflowsOf(from)) {
    const afterEl = to.elements[before.id];
    const after = afterEl?.kind === 'app_workflow' ? afterEl : undefined;
    const entity = entityOf(from, before.entityId);
    const entityKey = entity?.key ?? before.key;
    const afterKeys = new Set(after?.states.map((s) => s.key) ?? []);
    const taken = new Set<string>();
    const states: StateMapping[] = before.states.map((s) => {
      if (after !== undefined && afterKeys.has(s.key)) {
        taken.add(s.key);
        return { from: s.key, to: s.key, origin: 'same' as const };
      }
      return { from: s.key, to: null, origin: 'proposed' as const };
    });
    if (after !== undefined) {
      for (const mapping of states) {
        if (mapping.to !== null) continue;
        const source = before.states.find((s) => s.key === mapping.from);
        if (source === undefined) continue;
        const target = guessTarget(source, after, taken);
        if (target !== null) {
          mapping.to = target;
          taken.add(target);
        }
      }
    }
    const beforeKeys = new Set(before.states.map((s) => s.key));
    workflows.push({
      workflowId: before.id,
      workflowKey: before.key,
      workflowLabel: before.label,
      entityKey,
      decision: after === undefined ? 'finish_old' : 'migrate',
      table: guessTable([entityKey, before.key], tables, stateColumn),
      stateColumn,
      removed: after === undefined,
      states,
      finalStates: before.states.filter((s) => s.final === true).map((s) => s.key),
      addedStates: (after?.states ?? [])
        .filter((s) => !beforeKeys.has(s.key) && !taken.has(s.key))
        .map((s) => s.key),
    });
  }

  const fields: FieldMapping[] = [];
  for (const entry of diff.modified) {
    if (entry.kind !== 'app_entity') continue;
    const beforeEl = from.elements[entry.id];
    const afterEl = to.elements[entry.id];
    if (beforeEl?.kind !== 'app_entity' || afterEl?.kind !== 'app_entity') continue;
    const removed = entry.items.filter((i) => i.collection === 'fields' && i.change === 'removed');
    const added = entry.items.filter((i) => i.collection === 'fields' && i.change === 'added');
    for (const r of removed) {
      const old = beforeEl.fields.find((f) => f.key === r.key);
      if (old === undefined) continue;
      const same = added.filter(
        (a) => afterEl.fields.find((f) => f.key === a.key)?.type === old.type,
      );
      const inverse = removed.filter(
        (x) => beforeEl.fields.find((f) => f.key === x.key)?.type === old.type,
      );
      const target = same[0];
      if (same.length === 1 && inverse.length === 1 && target !== undefined) {
        const wf = workflows.find((w) => w.entityKey === afterEl.key);
        fields.push({
          entityKey: afterEl.key,
          table: wf?.table ?? guessTable([afterEl.key], tables, 'id'),
          from: old.key,
          to: target.key,
          origin: 'proposed',
        });
      }
    }
  }
  fields.sort((a, b) => (a.entityKey + a.from < b.entityKey + b.from ? -1 : 1));
  return {
    schema: 1,
    fromModelVersion: from.version,
    toModelVersion: to.version,
    workflows,
    fields,
  };
}

// ------------------------------------------------------------------ validation

/**
 * Contrôle une correspondance modifiée contre les deux modèles ; aucune erreur : prête à être validée.
 * Avec `tables` (tables du code généré de la version N+1), la table et la colonne d'état de chaque
 * circuit, la table et la colonne des champs sont aussi contrôlées contre le schéma réel.
 */
export function validateMigrationMap(
  map: MigrationMap,
  from: AppModel,
  to: AppModel,
  tables?: readonly TableCandidate[],
): MigrationIssue[] {
  const issues: MigrationIssue[] = [];
  const known = tables === undefined ? null : new Map(tables.map((t) => [t.name, t.columns]));
  const wfFrom = new Map(workflowsOf(from).map((w) => [w.id, w]));
  const wfTo = new Map(workflowsOf(to).map((w) => [w.id, w]));
  const seen = new Set<string>();
  if (map.workflows.length === 0) issues.push({ code: 'NO_WORKFLOW' });
  for (const w of map.workflows) {
    seen.add(w.workflowId);
    const before = wfFrom.get(w.workflowId);
    if (before === undefined) {
      issues.push({ code: 'WORKFLOW_UNKNOWN', workflowKey: w.workflowKey });
      continue;
    }
    const after = wfTo.get(w.workflowId);
    if (after === undefined && w.decision === 'migrate') {
      issues.push({ code: 'WORKFLOW_REMOVED', workflowKey: w.workflowKey });
    }
    if (w.table === null) issues.push({ code: 'TABLE_MISSING', workflowKey: w.workflowKey });
    else if (known !== null) {
      const columns = known.get(w.table);
      if (columns === undefined) {
        issues.push({ code: 'TABLE_UNKNOWN', workflowKey: w.workflowKey });
      } else if (!columns.includes(w.stateColumn)) {
        issues.push({ code: 'COLUMN_UNKNOWN', workflowKey: w.workflowKey });
      } else if (
        w.decision === 'migrate' &&
        !columns.includes(VERSION_COLUMN) &&
        hasChain(w.states)
      ) {
        // Sans colonne de version, rien ne distingue un dossier déjà migré : relancer le script
        // le ferait avancer encore (A -> B -> C).
        issues.push({ code: 'MAPPING_NOT_IDEMPOTENT', workflowKey: w.workflowKey });
      }
    }
    if (w.decision !== 'migrate' || after === undefined) continue;
    const fromStates = new Set(before.states.map((s) => s.key));
    const toStates = new Set(after.states.map((s) => s.key));
    const covered = new Set<string>();
    for (const s of w.states) {
      if (!fromStates.has(s.from) || covered.has(s.from)) {
        issues.push({ code: 'STATE_DUPLICATE', workflowKey: w.workflowKey, state: s.from });
        continue;
      }
      covered.add(s.from);
      if (s.to === null) {
        issues.push({ code: 'STATE_UNMAPPED', workflowKey: w.workflowKey, state: s.from });
      } else if (!toStates.has(s.to)) {
        issues.push({ code: 'STATE_TARGET_UNKNOWN', workflowKey: w.workflowKey, state: s.from });
      }
    }
    for (const key of fromStates) {
      if (!covered.has(key)) {
        issues.push({ code: 'STATE_UNMAPPED', workflowKey: w.workflowKey, state: key });
      }
    }
  }
  for (const id of wfFrom.keys()) {
    const w = wfFrom.get(id);
    if (!seen.has(id) && w !== undefined) {
      issues.push({ code: 'WORKFLOW_MISSING', workflowKey: w.key });
    }
  }
  // Une table ne peut porter qu'un choix : ses dossiers sont aiguillés ensemble.
  const byTable = new Map<string, Set<VersionDecision>>();
  for (const w of map.workflows) {
    if (w.table === null) continue;
    const set = byTable.get(w.table) ?? new Set<VersionDecision>();
    set.add(w.decision);
    byTable.set(w.table, set);
  }
  for (const w of map.workflows) {
    if (w.table !== null && (byTable.get(w.table)?.size ?? 0) > 1) {
      issues.push({ code: 'TABLE_SHARED_DECISIONS', workflowKey: w.workflowKey });
    }
  }
  // Deux circuits sur la même colonne d'état d'une même table : leurs dossiers ne se distinguent
  // pas (le code généré n'a pas de colonne de circuit), le script d'un circuit rejetterait les
  // états de l'autre.
  const byColumn = new Map<string, string[]>();
  for (const w of map.workflows) {
    if (w.table === null) continue;
    const key = `${w.table}\u0000${w.stateColumn}`;
    byColumn.set(key, [...(byColumn.get(key) ?? []), w.workflowKey]);
  }
  for (const keys of byColumn.values()) {
    if (keys.length > 1) {
      for (const workflowKey of keys) issues.push({ code: 'TABLE_STATE_SHARED', workflowKey });
    }
  }
  for (const f of map.fields) {
    if (f.table === null)
      issues.push({ code: 'FIELD_TABLE_MISSING', field: `${f.entityKey}.${f.from}` });
    else if (known !== null) {
      const columns = known.get(f.table);
      if (columns === undefined) {
        issues.push({ code: 'TABLE_UNKNOWN', field: `${f.entityKey}.${f.from}` });
      } else if (!columns.includes(f.to)) {
        issues.push({ code: 'COLUMN_UNKNOWN', field: `${f.entityKey}.${f.from}` });
      }
    }
    const entityFrom = [...Object.values(from.elements)].find(
      (e): e is AppEntity => e.kind === 'app_entity' && e.key === f.entityKey,
    );
    const entityTo = [...Object.values(to.elements)].find(
      (e): e is AppEntity => e.kind === 'app_entity' && e.key === f.entityKey,
    );
    if (
      entityFrom?.fields.some((x) => x.key === f.from) !== true ||
      entityTo?.fields.some((x) => x.key === f.to) !== true
    ) {
      issues.push({ code: 'FIELD_UNKNOWN', field: `${f.entityKey}.${f.from}` });
    }
  }
  return issues;
}

/** Une chaîne (A -> B, B -> C) ou un échange (A <-> B) : une cible est aussi un état de départ remappé. */
function hasChain(states: readonly StateMapping[]): boolean {
  const moved = states.filter((s) => s.to !== null && s.to !== s.from);
  const sources = new Set(moved.map((s) => s.from));
  return moved.some((s) => s.to !== null && sources.has(s.to));
}

/** Plan de la version : migration seule, ou versions parallèles dès qu'un circuit finit sur N. */
export type VersionMode = 'migration' | 'parallel';

export interface VersionPlanShape {
  mode: VersionMode;
  /** Circuits qui migrent. */
  migrate: WorkflowMigration[];
  /** Circuits dont les dossiers ouverts finissent sur la version N. */
  finishOld: WorkflowMigration[];
  /** Tables des dossiers (registre de l'aiguillage) : toutes celles qui portent un circuit. */
  registryTables: { table: string; stateColumn: string; finalStates: string[] }[];
}

export function versionPlanShape(map: MigrationMap): VersionPlanShape {
  const migrate = map.workflows.filter((w) => w.decision === 'migrate');
  const finishOld = map.workflows.filter((w) => w.decision === 'finish_old');
  const tables = new Map<
    string,
    { table: string; stateColumn: string; finalStates: Set<string> }
  >();
  for (const w of map.workflows) {
    if (w.table === null) continue;
    const entry = tables.get(w.table) ?? {
      table: w.table,
      stateColumn: w.stateColumn,
      finalStates: new Set<string>(),
    };
    for (const s of w.finalStates) entry.finalStates.add(s);
    tables.set(w.table, entry);
  }
  return {
    mode: finishOld.length > 0 ? 'parallel' : 'migration',
    migrate,
    finishOld,
    registryTables: [...tables.values()]
      .sort((a, b) => (a.table < b.table ? -1 : 1))
      .map((t) => ({ ...t, finalStates: [...t.finalStates].sort() })),
  };
}

// ------------------------------------------------------------------ script SQL

const ident = (name: string): string => {
  if (!SQL_IDENTIFIER.test(name)) throw new Error(`Identifiant SQL invalide : ${name}`);
  return `"${name}"`;
};
const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const stateKey = (value: string): string => {
  if (!KEY.test(value)) throw new Error(`Clé d'état invalide : ${value}`);
  return value;
};

export interface MigrationScriptOptions {
  fromVersion: string;
  toVersion: string;
}

/**
 * Formes sous lesquelles l'aiguillage reconnaît une version (`matchVersion` : exacte, majeur,
 * majeur.mineur) : une ligne marquée « 2 » ou « 2.0 » est déjà sur la version 2.0.0.
 */
export function versionForms(version: string): string[] {
  const [major = '', minor = ''] = version.split('.');
  return [major, `${major}.${minor}`, version];
}

/** Colonne portant la version de l'application sur chaque dossier (registre de l'aiguillage). */
export const VERSION_COLUMN = 'app_version';

/**
 * Script SQL de migration, déterministe : même correspondance, même script (empreinte stable).
 * Il suppose le schéma de la version N+1 déjà appliqué (les migrations de l'application). Il est
 * idempotent : une seconde exécution ne change rien. Il échoue (et annule tout, l'outil l'exécute
 * dans une seule transaction) si une table manque ou si un dossier reste dans un état que la
 * version N+1 ne connaît pas.
 *
 * - circuits qui migrent : états remappés, trace dans `workflow_history` si la table existe, champs
 *   renommés recopiés, version de l'application des dossiers passée à N+1 ;
 * - circuits qui finissent sur N : seule la valeur par défaut de `app_version` change, pour que les
 *   nouveaux dossiers soient ouverts sur N+1 (les dossiers ouverts gardent leur version).
 */
export function generateMigrationScript(
  map: MigrationMap,
  options: MigrationScriptOptions,
): string {
  if (!SQL_VERSION.test(options.fromVersion) || !SQL_VERSION.test(options.toVersion)) {
    throw new Error('Version invalide');
  }
  const out: string[] = [
    `-- Migration ${options.fromVersion} -> ${options.toVersion} (modèle ${String(map.fromModelVersion)} -> ${String(map.toModelVersion)}).`,
    '-- Générée par Processia à partir de la correspondance validée : ne pas modifier à la main.',
    '-- Exécutée dans une seule transaction, d’abord sur une copie de la base.',
    '',
  ];
  const details = JSON.stringify({ from: options.fromVersion, to: options.toVersion });
  const shape = versionPlanShape(map);
  const tablesDone = new Set<string>();

  for (const w of shape.migrate) {
    if (w.table === null) throw new Error(`Table manquante pour ${w.workflowKey}`);
    const table = ident(w.table);
    const column = ident(w.stateColumn);
    const changed = w.states.filter((s) => s.to !== null && s.to !== s.from);
    const known = w.states.map((s) => lit(stateKey(s.to ?? s.from)));
    const marker = ident(VERSION_COLUMN);
    out.push(`-- Circuit ${w.workflowKey} : ${w.table}.${w.stateColumn}`);
    out.push(
      'DO $migration$',
      'DECLARE',
      '  marked boolean;',
      '  unknown_state boolean;',
      "  skip text := '';",
      'BEGIN',
    );
    out.push(
      `  IF to_regclass(${lit(w.table)}) IS NULL THEN`,
      `    RAISE EXCEPTION 'MIGRATION_TABLE_MISSING %', ${lit(w.table)};`,
      '  END IF;',
      // Les dossiers déjà passés à la version N+1 (colonne de version) ne sont jamais remappés une
      // seconde fois : c'est ce qui rend idempotents une chaîne (A -> B, B -> C) ou un échange.
      `  marked := EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = ${lit(w.table)} AND column_name = ${lit(VERSION_COLUMN)} AND table_schema = ANY (current_schemas(true)));`,
      '  IF marked THEN',
      `    skip := ${lit(` AND (${marker} IS NULL OR ${marker} NOT IN (${versionForms(options.toVersion).map(lit).join(', ')}))`)};`,
      '  END IF;',
    );
    if (changed.length > 0) {
      const when = changed
        .map((s) => `WHEN ${lit(stateKey(s.from))} THEN ${lit(stateKey(s.to as string))}`)
        .join(' ');
      const fromList = changed.map((s) => lit(s.from)).join(', ');
      out.push(
        "  IF to_regclass('workflow_history') IS NOT NULL THEN",
        `    EXECUTE $sql$ INSERT INTO workflow_history (workflow_key, entity_id, from_state, to_state, transition_key, at, details) SELECT ${lit(w.workflowKey)}, t.id, t.${column}, CASE t.${column} ${when} END, 'migration', now(), ${lit(details)}::jsonb FROM ${table} t WHERE t.${column} IN (${fromList}) $sql$ || skip;`,
        '  END IF;',
        `  EXECUTE $sql$ UPDATE ${table} SET ${column} = CASE ${column} ${when} END WHERE ${column} IN (${fromList}) $sql$ || skip;`,
      );
    }
    out.push(
      `  EXECUTE $sql$ SELECT EXISTS (SELECT 1 FROM ${table} WHERE ${column} NOT IN (${known.join(', ')}) $sql$ || skip || ')' INTO unknown_state;`,
      '  IF unknown_state THEN',
      `    RAISE EXCEPTION 'MIGRATION_STATE_UNKNOWN %', ${lit(w.table)};`,
      '  END IF;',
    );
    out.push('END', '$migration$;', '');
  }

  // Version de l'application des dossiers, une fois TOUS les circuits d'une table remappés (deux
  // circuits peuvent partager une table sur des colonnes d'état différentes).
  for (const w of shape.migrate) {
    if (w.table === null || tablesDone.has(w.table)) continue;
    tablesDone.add(w.table);
    const table = ident(w.table);
    out.push(
      `-- Version de l'application des dossiers de ${w.table}`,
      'DO $migration$',
      'BEGIN',
      `  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = ${lit(w.table)} AND column_name = ${lit(VERSION_COLUMN)} AND table_schema = ANY (current_schemas(true))) THEN`,
      `    EXECUTE $sql$ UPDATE ${table} SET ${ident(VERSION_COLUMN)} = ${lit(options.toVersion)} WHERE ${ident(VERSION_COLUMN)} IS DISTINCT FROM ${lit(options.toVersion)} $sql$;`,
      `    EXECUTE $sql$ ALTER TABLE ${table} ALTER COLUMN ${ident(VERSION_COLUMN)} SET DEFAULT ${lit(options.toVersion)} $sql$;`,
      '  END IF;',
      'END',
      '$migration$;',
      '',
    );
  }

  for (const f of map.fields) {
    if (f.table === null) throw new Error(`Table manquante pour le champ ${f.from}`);
    const table = ident(f.table);
    out.push(
      `-- Champ ${f.entityKey}.${f.from} -> ${f.to}`,
      'DO $migration$',
      'BEGIN',
      `  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = ${lit(f.table)} AND column_name = ${lit(f.from)} AND table_schema = ANY (current_schemas(true)))`,
      `     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = ${lit(f.table)} AND column_name = ${lit(f.to)} AND table_schema = ANY (current_schemas(true))) THEN`,
      `    EXECUTE $sql$ UPDATE ${table} SET ${ident(f.to)} = ${ident(f.from)} WHERE ${ident(f.to)} IS NULL AND ${ident(f.from)} IS NOT NULL $sql$;`,
      '  END IF;',
      'END',
      '$migration$;',
      '',
    );
  }

  const done = new Set<string>(tablesDone);
  for (const w of shape.finishOld) {
    if (w.table === null || done.has(w.table)) continue;
    done.add(w.table);
    out.push(
      `-- Fin sur l'ancienne version (${w.workflowKey}) : les nouveaux dossiers de ${w.table} s'ouvrent sur ${options.toVersion}.`,
      'DO $migration$',
      'BEGIN',
      `  IF to_regclass(${lit(w.table)}) IS NULL THEN`,
      `    RAISE EXCEPTION 'MIGRATION_TABLE_MISSING %', ${lit(w.table)};`,
      '  END IF;',
      `  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = ${lit(w.table)} AND column_name = ${lit(VERSION_COLUMN)} AND table_schema = ANY (current_schemas(true))) THEN`,
      `    EXECUTE $sql$ ALTER TABLE ${ident(w.table)} ALTER COLUMN ${ident(VERSION_COLUMN)} SET DEFAULT ${lit(options.toVersion)} $sql$;`,
      '  END IF;',
      'END',
      '$migration$;',
      '',
    );
  }
  return `${out.join('\n').trimEnd()}\n`;
}

// ------------------------------------------------------------------ jeu d'essai du script

export interface MigrationScenarioRow {
  table: string;
  workflowKey: string;
  stateColumn: string;
  /** État de départ (version N). */
  from: string;
  /** État attendu après la migration. */
  expected: string;
  /** Vrai si le dossier est clos dans la version N (état final). */
  closed: boolean;
}

/**
 * Un dossier par état de départ de chaque circuit qui migre : c'est le jeu d'essai du test sur
 * copie côté Processia (la copie réelle des données du client est testée par `processia-app`).
 */
export function migrationScenarios(map: MigrationMap): MigrationScenarioRow[] {
  const rows: MigrationScenarioRow[] = [];
  for (const w of versionPlanShape(map).migrate) {
    if (w.table === null) continue;
    for (const s of w.states) {
      rows.push({
        table: w.table,
        workflowKey: w.workflowKey,
        stateColumn: w.stateColumn,
        from: s.from,
        expected: s.to ?? s.from,
        closed: w.finalStates.includes(s.from),
      });
    }
  }
  return rows;
}
