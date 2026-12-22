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

describe('scanTables : formes de DDL valides', () => {
  const cols = (text: string, table = 't'): string[] | undefined =>
    scanTables(src(text)).find((x) => x.name === table)?.columns;

  it('ADD sans le mot COLUMN', () => {
    expect(cols('CREATE TABLE t (id uuid);\nALTER TABLE t ADD note text;')).toEqual(['id', 'note']);
  });

  it('plusieurs ADD dans un même ALTER', () => {
    expect(
      cols(
        'CREATE TABLE t (id uuid);\nALTER TABLE t ADD COLUMN a text, ADD COLUMN b integer NOT NULL DEFAULT 0, ADD c numeric(10, 2);',
      ),
    ).toEqual(['a', 'b', 'c', 'id']);
  });

  it('IF NOT EXISTS, guillemets, ONLY, schéma public', () => {
    expect(
      cols(
        'CREATE TABLE "t" (id uuid);\nALTER TABLE IF EXISTS ONLY public."t" ADD COLUMN IF NOT EXISTS "Note_x" text;',
      ),
    ).toEqual(['id', 'note_x']);
  });

  it('ignore les ADD CONSTRAINT / PRIMARY KEY / FOREIGN KEY et les autres actions', () => {
    expect(
      cols(
        `CREATE TABLE t (id uuid, state text);
ALTER TABLE t ADD CONSTRAINT t_c CHECK (state IN ('a', 'b')), ADD COLUMN z text, ALTER COLUMN state SET DEFAULT 'a';
ALTER TABLE t ADD FOREIGN KEY (id) REFERENCES u (id);
ALTER TABLE t ADD PRIMARY KEY (id);`,
      ),
    ).toEqual(['id', 'state', 'z']);
  });

  it('virgules et parenthèses dans les commentaires d’un CREATE TABLE', () => {
    expect(
      cols(`CREATE TABLE t (
  id uuid, -- identifiant (unique, généré
  /* un commentaire (avec, des virgules
     et une parenthèse ouverte */
  state text, -- état : a, b)
  note text
);`),
    ).toEqual(['id', 'note', 'state']);
  });

  it('un ALTER dans un commentaire n’ajoute rien', () => {
    expect(
      cols(
        'CREATE TABLE t (id uuid);\n-- ALTER TABLE t ADD COLUMN fantome text;\n/* ALTER TABLE t ADD ghost text; */',
      ),
    ).toEqual(['id']);
  });

  it('ALTER dans un gabarit TypeScript', () => {
    expect(
      cols(
        'export const up = `CREATE TABLE t (id uuid)`;\nexport const two = `ALTER TABLE t ADD a text, ADD b text`;',
      ),
    ).toEqual(['a', 'b', 'id']);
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
