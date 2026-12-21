import { describe, expect, it } from 'vitest';
import {
  destructiveStatements,
  migrationSources,
  parallelSafe,
  scanTables,
} from './schema-scan.js';

const src = (text: string) => [{ path: 'apps/api/src/db/migrations.ts', text }];

describe('scanTables', () => {
  it('lit les colonnes des CREATE TABLE sans les contraintes', () => {
    const tables = scanTables(
      src(`CREATE TABLE client_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state text NOT NULL CHECK (state IN ('a', 'b')),
  amount numeric(12, 2),
  app_version text NOT NULL DEFAULT '1',
  PRIMARY KEY (id),
  UNIQUE (state, amount)
);`),
    );
    expect(tables).toEqual([
      { name: 'client_files', columns: ['amount', 'app_version', 'id', 'state'] },
    ]);
  });

  it('prend en compte ADD COLUMN', () => {
    const tables = scanTables(
      src(`CREATE TABLE t (id uuid, state text);
ALTER TABLE t ADD COLUMN IF NOT EXISTS note text;`),
    );
    expect(tables[0]?.columns).toEqual(['id', 'note', 'state']);
  });
});

describe('versions parallèles', () => {
  it('une instruction destructive nouvelle interdit le mode parallèle', () => {
    const before = src('CREATE TABLE t (id uuid);');
    const after = src('CREATE TABLE t (id uuid);\nALTER TABLE t RENAME COLUMN a TO b;');
    const res = parallelSafe(before, after);
    expect(res.safe).toBe(false);
    expect(res.statements[0]).toContain('rename');
  });

  it('une instruction déjà présente dans N ne compte pas', () => {
    const both = src('DROP TABLE IF EXISTS old_stuff;');
    expect(destructiveStatements(both)).toHaveLength(1);
    expect(parallelSafe(both, both).safe).toBe(true);
  });

  it('un ajout de colonne ou de table est sûr', () => {
    const res = parallelSafe(
      src('CREATE TABLE t (id uuid);'),
      src('CREATE TABLE t (id uuid);\nALTER TABLE t ADD COLUMN x text;\nCREATE TABLE u (id uuid);'),
    );
    expect(res.safe).toBe(true);
  });
});

describe('migrationSources', () => {
  it('ne garde que les fichiers de migrations de l’API', () => {
    const files = [
      { path: 'apps/api/src/db/migrations.ts', data: Buffer.from('x') },
      { path: 'apps/web/src/db/migrations.ts', data: Buffer.from('x') },
      { path: 'apps/api/src/cases/cases.service.ts', data: Buffer.from('x') },
    ];
    expect(migrationSources(files).map((f) => f.path)).toEqual(['apps/api/src/db/migrations.ts']);
  });
});
