import { migrationScenarios, versionPlanShape, type MigrationMap } from '@processia/model';
import type { MissionTx } from '@processia/db';
import { sql } from 'drizzle-orm';

export type ScriptTestCode = 'SCRIPT_FAILED' | 'STATE_MISMATCH' | 'NOT_IDEMPOTENT';

export interface ScriptTestResult {
  ok: boolean;
  passes: number;
  rows: number;
  errorCode: ScriptTestCode | null;
}

const q = (name: string): string => `"${name}"`;
const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * Test du script sur une copie : tables temporaires (supprimées à la fin de la transaction, que
 * l'appelant annule) reproduisant les tables des dossiers, un dossier par état de départ. Le script
 * est exécuté deux fois : après la première, chaque dossier est dans l'état attendu et porte la
 * version N+1 ; la seconde ne change rien (idempotence). La copie des données réelles du client est
 * testée par `processia-app` à la mise à jour. Aucun contenu de mission : seulement des clés d'état.
 */
export async function testMigrationScript(
  tx: MissionTx,
  map: MigrationMap,
  script: string,
  versions: { from: string; to: string },
): Promise<ScriptTestResult> {
  const scenarios = migrationScenarios(map);
  const columns = new Map<string, Set<string>>();
  const add = (table: string, column: string): void => {
    const set = columns.get(table) ?? new Set<string>();
    set.add(column);
    columns.set(table, set);
  };
  for (const w of map.workflows) if (w.table !== null) add(w.table, w.stateColumn);
  for (const f of map.fields) {
    if (f.table === null) continue;
    add(f.table, f.from);
    add(f.table, f.to);
  }
  const result = (code: ScriptTestCode | null, passes: number): ScriptTestResult => ({
    ok: code === null,
    passes,
    rows: scenarios.length,
    errorCode: code,
  });
  try {
    for (const [table, cols] of columns) {
      const defs = [...cols].map((c) => `${q(c)} text`).join(', ');
      const extra = cols.has('app_version')
        ? ''
        : `, "app_version" text DEFAULT ${lit(versions.from)}`;
      await tx.execute(
        sql.raw(
          `CREATE TEMP TABLE ${q(table)} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${defs}${extra}) ON COMMIT DROP`,
        ),
      );
    }
    await tx.execute(
      sql.raw(
        'CREATE TEMP TABLE workflow_history (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workflow_key text, entity_id uuid, from_state text, to_state text, transition_key text, at timestamptz, details jsonb) ON COMMIT DROP',
      ),
    );
    for (const s of scenarios) {
      await tx.execute(
        sql.raw(`INSERT INTO ${q(s.table)} (${q(s.stateColumn)}) VALUES (${lit(s.from)})`),
      );
    }
    const expected = new Map<string, Map<string, number>>();
    for (const s of scenarios) {
      const key = `${s.table}\u0000${s.stateColumn}`;
      const counts = expected.get(key) ?? new Map<string, number>();
      counts.set(s.expected, (counts.get(s.expected) ?? 0) + 1);
      expected.set(key, counts);
    }
    const migrating = [...new Set(versionPlanShape(map).migrate.map((w) => w.table))].filter(
      (t): t is string => t !== null,
    );

    const verify = async (): Promise<boolean> => {
      for (const [key, counts] of expected) {
        const [table = '', column = ''] = key.split('\u0000');
        const res = await tx.execute(
          sql.raw(
            `SELECT ${q(column)} AS s, count(*)::int AS n FROM ${q(table)} WHERE ${q(column)} IS NOT NULL GROUP BY 1`,
          ),
        );
        const actual = new Map<string, number>(
          (res.rows as { s: string; n: number }[]).map((r) => [r.s, r.n]),
        );
        if (actual.size !== counts.size) return false;
        for (const [state, n] of counts) if (actual.get(state) !== n) return false;
      }
      for (const table of migrating) {
        const res = await tx.execute(
          sql.raw(
            `SELECT count(*)::int AS n FROM ${q(table)} WHERE "app_version" <> ${lit(versions.to)}`,
          ),
        );
        if (((res.rows as { n: number }[])[0]?.n ?? 0) > 0) return false;
      }
      return true;
    };

    await tx.execute(sql.raw(script));
    if (!(await verify())) return result('STATE_MISMATCH', 1);
    await tx.execute(sql.raw(script));
    if (!(await verify())) return result('NOT_IDEMPOTENT', 2);
    return result(null, 2);
  } catch {
    return result('SCRIPT_FAILED', 0);
  }
}
