import { describe, expect, it } from 'vitest';
import type { AppModel } from './schema/app-model.js';
import type { AppEntity, AppWorkflow } from './schema/elements.js';
import { buildAppModel } from './testing/factories.js';
import { smallModel } from './testing/small-model.js';
import {
  MigrationMapSchema,
  generateMigrationScript,
  guessTable,
  migrationScenarios,
  proposeMigrationMap,
  validateMigrationMap,
  versionPlanShape,
  type MigrationMap,
} from './versions.js';

function clone(model: AppModel): AppModel {
  return structuredClone(model);
}

/** Version N+1 : l'état `ouvert` devient `en_cours`, un état `controle` est ajouté. */
function nextVersion(): { from: AppModel; to: AppModel; workflowId: string; entityId: string } {
  const { model, ids } = smallModel();
  const to = clone(model);
  to.version = 2;
  const wf = to.elements[ids['workflow'] as string] as AppWorkflow;
  wf.states = [
    { key: 'en_cours', label: 'Ouvert', initial: true },
    { key: 'controle', label: 'Contrôle' },
    { key: 'clos', label: 'Clos', final: true },
  ];
  wf.transitions = [
    { key: 'controler', label: 'Contrôler', from: 'en_cours', to: 'controle', roleIds: [] },
    { key: 'clore', label: 'Clore', from: 'controle', to: 'clos', roleIds: [] },
  ];
  return {
    from: model,
    to,
    workflowId: ids['workflow'] as string,
    entityId: ids['entity'] as string,
  };
}

describe('proposeMigrationMap', () => {
  it('reconduit les états de même clé et rapproche un état renommé par son libellé', () => {
    const { from, to } = nextVersion();
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['id', 'state', 'app_version'] }],
    });
    expect(MigrationMapSchema.safeParse(map).success).toBe(true);
    expect(map.fromModelVersion).toBe(1);
    expect(map.toModelVersion).toBe(2);
    const wf = map.workflows[0];
    expect(wf?.decision).toBe('migrate');
    expect(wf?.table).toBe('dossiers');
    expect(wf?.states).toEqual([
      { from: 'ouvert', to: 'en_cours', origin: 'proposed' },
      { from: 'clos', to: 'clos', origin: 'same' },
    ]);
    expect(wf?.addedStates).toEqual(['controle']);
    expect(wf?.finalStates).toEqual(['clos']);
  });

  it('laisse sans cible un état disparu sans équivalent, et le signale', () => {
    const { from, to, workflowId } = nextVersion();
    const wf = to.elements[workflowId] as AppWorkflow;
    wf.states = wf.states.map((s) => (s.key === 'en_cours' ? { ...s, label: 'Instruction' } : s));
    const map = proposeMigrationMap(from, to, { tables: [] });
    expect(map.workflows[0]?.states[0]).toEqual({ from: 'ouvert', to: null, origin: 'proposed' });
    expect(map.workflows[0]?.table).toBeNull();
    const codes = validateMigrationMap(map, from, to).map((i) => i.code);
    expect(codes).toContain('STATE_UNMAPPED');
    expect(codes).toContain('TABLE_MISSING');
  });

  it('un circuit disparu ne peut que finir sur l’ancienne version', () => {
    const { from, to, workflowId } = nextVersion();
    delete to.elements[workflowId];
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state'] }],
    });
    expect(map.workflows[0]).toMatchObject({ removed: true, decision: 'finish_old' });
    expect(validateMigrationMap(map, from, to)).toEqual([]);
    const forced: MigrationMap = {
      ...map,
      workflows: map.workflows.map((w) => ({ ...w, decision: 'migrate' as const })),
    };
    expect(validateMigrationMap(forced, from, to).map((i) => i.code)).toContain('WORKFLOW_REMOVED');
  });

  it('propose le renommage d’un champ (un disparu, un ajouté, même type)', () => {
    const { from, to, entityId } = nextVersion();
    const entity = to.elements[entityId] as AppEntity;
    entity.fields = [
      { key: 'denomination', label: 'Dénomination', type: 'text', required: true },
      { key: 'montant', label: 'Montant', type: 'amount', required: false },
    ];
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state'] }],
    });
    expect(map.fields).toEqual([
      {
        entityKey: 'dossier',
        table: 'dossiers',
        from: 'nom',
        to: 'denomination',
        origin: 'proposed',
      },
    ]);
  });

  it('est déterministe', () => {
    const { from, to } = nextVersion();
    const a = proposeMigrationMap(from, to, { tables: [] });
    const b = proposeMigrationMap(clone(from), clone(to), { tables: [] });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('guessTable', () => {
  const tables = [
    { name: 'client_files', columns: ['state'] },
    { name: 'reminders', columns: ['state'] },
    { name: 'users', columns: ['id'] },
  ];
  it('choisit la table qui porte un état et partage un mot', () => {
    expect(guessTable(['relance', 'reminder'], tables, 'state')).toBe('reminders');
    expect(guessTable(['file'], tables, 'state')).toBe('client_files');
  });
  it('renonce en cas d’ambiguïté ou d’absence', () => {
    expect(guessTable(['dossier'], tables, 'state')).toBeNull();
    expect(guessTable(['client', 'file', 'reminder'], tables, 'state')).toBe('client_files');
    expect(
      guessTable(
        ['x_file'],
        [
          { name: 'a_file', columns: ['state'] },
          { name: 'b_file', columns: ['state'] },
        ],
        'state',
      ),
    ).toBeNull();
  });
});

describe('validateMigrationMap', () => {
  function validMap(): { map: MigrationMap; from: AppModel; to: AppModel } {
    const { from, to } = nextVersion();
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state'] }],
    });
    return { map, from, to };
  }

  it('accepte la proposition complète', () => {
    const { map, from, to } = validMap();
    expect(validateMigrationMap(map, from, to)).toEqual([]);
  });

  it('refuse une cible inconnue, un état oublié et un circuit absent de la correspondance', () => {
    const { map, from, to } = validMap();
    const wf = map.workflows[0];
    if (wf === undefined) throw new Error('circuit');
    const bad: MigrationMap = {
      ...map,
      workflows: [{ ...wf, states: [{ from: 'ouvert', to: 'inconnu', origin: 'manual' }] }],
    };
    const codes = validateMigrationMap(bad, from, to).map((i) => i.code);
    expect(codes).toContain('STATE_TARGET_UNKNOWN');
    expect(codes).toContain('STATE_UNMAPPED');
    expect(validateMigrationMap({ ...map, workflows: [] }, from, to).map((i) => i.code)).toEqual(
      expect.arrayContaining(['NO_WORKFLOW', 'WORKFLOW_MISSING']),
    );
  });

  it('refuse deux choix différents sur la même table', () => {
    const { from, to, workflowId } = nextVersion();
    const second: AppWorkflow = {
      ...(from.elements[workflowId] as AppWorkflow),
      id: 'wf-second',
      key: 'second',
    };
    const f2 = buildAppModel([...Object.values(from.elements), second]);
    const t2 = buildAppModel([...Object.values(to.elements), second], { version: 2 });
    const map = proposeMigrationMap(f2, t2, { tables: [{ name: 'dossiers', columns: ['state'] }] });
    const [a, b] = map.workflows;
    if (a === undefined || b === undefined) throw new Error('circuits');
    const mixed: MigrationMap = {
      ...map,
      workflows: [
        { ...a, table: 'dossiers', decision: 'migrate' },
        { ...b, table: 'dossiers', decision: 'finish_old' },
      ],
    };
    expect(validateMigrationMap(mixed, f2, t2).map((i) => i.code)).toContain(
      'TABLE_SHARED_DECISIONS',
    );
  });
});

describe('validateMigrationMap contre les tables du code généré', () => {
  const setup = (): { map: MigrationMap; from: AppModel; to: AppModel } => {
    const { from, to } = nextVersion();
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state', 'app_version'] }],
    });
    return { map, from, to };
  };
  const codes = (
    map: MigrationMap,
    from: AppModel,
    to: AppModel,
    tables: { name: string; columns: string[] }[],
  ): string[] => validateMigrationMap(map, from, to, tables).map((i) => i.code);

  it('signale une table ou une colonne d’état absente du schéma scanné', () => {
    const { map, from, to } = setup();
    expect(codes(map, from, to, [{ name: 'dossiers', columns: ['state', 'app_version'] }])).toEqual(
      [],
    );
    expect(codes(map, from, to, [{ name: 'autre', columns: ['state'] }])).toContain(
      'TABLE_UNKNOWN',
    );
    expect(codes(map, from, to, [{ name: 'dossiers', columns: ['id'] }])).toContain(
      'COLUMN_UNKNOWN',
    );
    // Sans tables scannées, aucun contrôle de ce type (compatibilité).
    expect(validateMigrationMap(map, from, to)).toEqual([]);
  });

  it('contrôle aussi la table et la colonne cible d’un champ', () => {
    const { map, from, to } = setup();
    const withField: MigrationMap = {
      ...map,
      fields: [
        {
          entityKey: 'dossier',
          table: 'dossiers',
          from: 'nom',
          to: 'denomination',
          origin: 'manual',
        },
      ],
    };
    const tables = [{ name: 'dossiers', columns: ['state', 'app_version'] }];
    expect(codes(withField, from, to, tables)).toContain('COLUMN_UNKNOWN');
    expect(
      codes(withField, from, to, [
        { name: 'dossiers', columns: ['state', 'app_version', 'denomination'] },
      ]),
    ).not.toContain('COLUMN_UNKNOWN');
    expect(codes(withField, from, to, [{ name: 'autre', columns: ['denomination'] }])).toContain(
      'TABLE_UNKNOWN',
    );
  });

  it('refuse deux circuits sur la même colonne d’état d’une table', () => {
    const { from, to, workflowId } = nextVersion();
    const second: AppWorkflow = {
      ...(from.elements[workflowId] as AppWorkflow),
      id: 'wf-second',
      key: 'second',
    };
    const f2 = buildAppModel([...Object.values(from.elements), second]);
    const t2 = buildAppModel([...Object.values(to.elements), second], { version: 2 });
    const map = proposeMigrationMap(f2, t2, { tables: [] });
    const shared: MigrationMap = {
      ...map,
      workflows: map.workflows.map((w) => ({ ...w, table: 'dossiers', stateColumn: 'state' })),
    };
    expect(validateMigrationMap(shared, f2, t2).map((i) => i.code)).toContain('TABLE_STATE_SHARED');
    const apart: MigrationMap = {
      ...shared,
      workflows: shared.workflows.map((w, i) => ({
        ...w,
        stateColumn: i === 0 ? 'state' : 'state_two',
      })),
    };
    expect(validateMigrationMap(apart, f2, t2).map((i) => i.code)).not.toContain(
      'TABLE_STATE_SHARED',
    );
  });

  it('une chaîne ou un échange n’est accepté que si la table porte la colonne de version', () => {
    const { map, from, to } = setup();
    const wf = map.workflows[0];
    if (wf === undefined) throw new Error('circuit');
    const chain: MigrationMap = {
      ...map,
      workflows: [
        {
          ...wf,
          states: [
            { from: 'ouvert', to: 'en_cours', origin: 'manual' },
            { from: 'clos', to: 'clos', origin: 'same' },
          ],
        },
      ],
    };
    // Un état de départ « en_cours » n'existe pas dans le modèle N : une chaîne se teste sur les
    // clés du mapping lui-même, ici ouvert -> clos et clos -> ouvert (échange).
    const swap: MigrationMap = {
      ...map,
      workflows: [
        {
          ...wf,
          states: [
            { from: 'ouvert', to: 'clos', origin: 'manual' },
            { from: 'clos', to: 'ouvert', origin: 'manual' },
          ],
        },
      ],
    };
    const bare = [{ name: 'dossiers', columns: ['state'] }];
    const marked = [{ name: 'dossiers', columns: ['state', 'app_version'] }];
    expect(codes(chain, from, to, bare)).not.toContain('MAPPING_NOT_IDEMPOTENT');
    expect(codes(swap, from, to, bare)).toContain('MAPPING_NOT_IDEMPOTENT');
    expect(codes(swap, from, to, marked)).not.toContain('MAPPING_NOT_IDEMPOTENT');
  });
});

describe('versionPlanShape', () => {
  it('migration seule sans circuit qui finit sur N, parallèle sinon', () => {
    const { from, to } = nextVersion();
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state'] }],
    });
    expect(versionPlanShape(map).mode).toBe('migration');
    const parallel: MigrationMap = {
      ...map,
      workflows: map.workflows.map((w) => ({ ...w, decision: 'finish_old' as const })),
    };
    const shape = versionPlanShape(parallel);
    expect(shape.mode).toBe('parallel');
    expect(shape.registryTables).toEqual([
      { table: 'dossiers', stateColumn: 'state', finalStates: ['clos'] },
    ]);
  });
});

describe('generateMigrationScript', () => {
  const build = (): MigrationMap => {
    const { from, to } = nextVersion();
    return proposeMigrationMap(from, to, { tables: [{ name: 'dossiers', columns: ['state'] }] });
  };

  it('génère un script déterministe qui remappe les états et la version', () => {
    const map = build();
    const script = generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' });
    expect(script).toBe(generateMigrationScript(map, { fromVersion: '1.0.0', toVersion: '2.0.0' }));
    expect(script).toContain(`WHEN 'ouvert' THEN 'en_cours'`);
    expect(script).toContain('INSERT INTO workflow_history');
    expect(script).toContain(`SET DEFAULT '2.0.0'`);
    expect(script).toContain('MIGRATION_STATE_UNKNOWN');
    expect(script).not.toContain(`'clos' THEN 'clos'`);
  });

  it('n’avance jamais deux fois un dossier déjà passé à la version N+1 (chaîne, échange)', () => {
    const map = build();
    const wf = map.workflows[0];
    if (wf === undefined) throw new Error('circuit');
    const swap: MigrationMap = {
      ...map,
      workflows: [
        {
          ...wf,
          states: [
            { from: 'ouvert', to: 'clos', origin: 'manual' },
            { from: 'clos', to: 'ouvert', origin: 'manual' },
          ],
        },
      ],
    };
    const script = generateMigrationScript(swap, { fromVersion: '1.0.0', toVersion: '2.0.0' });
    // Le remappage et la trace ne touchent que les dossiers pas encore passés à N+1.
    expect(script).toContain(`NOT IN (''2'', ''2.0'', ''2.0.0'')`);
    expect(script).toMatch(/UPDATE "dossiers" SET "state" = CASE "state" .* \$sql\$ \|\| skip;/);
    expect(script).toMatch(/INSERT INTO workflow_history .* \$sql\$ \|\| skip;/);
    // La version est posée après tous les circuits de la table, pas entre deux circuits.
    expect(script.indexOf('UPDATE "dossiers" SET "state"')).toBeLessThan(
      script.indexOf('UPDATE "dossiers" SET "app_version"'),
    );
  });

  it('copie un champ renommé et ne touche que la valeur par défaut pour une fin sur l’ancienne version', () => {
    const map = build();
    const withField: MigrationMap = {
      ...map,
      fields: [
        {
          entityKey: 'dossier',
          table: 'dossiers',
          from: 'nom',
          to: 'denomination',
          origin: 'manual',
        },
      ],
      workflows: map.workflows.map((w) => ({ ...w, decision: 'finish_old' as const })),
    };
    const script = generateMigrationScript(withField, { fromVersion: '1.0.0', toVersion: '2.0.0' });
    expect(script).toContain('SET "denomination" = "nom"');
    expect(script).not.toContain('UPDATE "dossiers" SET "state"');
    expect(script).toContain(`SET DEFAULT '2.0.0'`);
  });

  it('refuse un identifiant ou une version invalide (aucune injection)', () => {
    const map = build();
    const bad: MigrationMap = {
      ...map,
      workflows: map.workflows.map((w) => ({ ...w, table: 'x"; DROP TABLE users; --' })),
    };
    expect(() =>
      generateMigrationScript(bad, { fromVersion: '1.0.0', toVersion: '2.0.0' }),
    ).toThrow();
    expect(() =>
      generateMigrationScript(map, { fromVersion: "1.0.0'; --", toVersion: '2.0.0' }),
    ).toThrow();
    expect(MigrationMapSchema.safeParse(bad).success).toBe(false);
  });
});

describe('migrationScenarios', () => {
  it('un dossier par état de départ des circuits qui migrent', () => {
    const { from, to } = nextVersion();
    const map = proposeMigrationMap(from, to, {
      tables: [{ name: 'dossiers', columns: ['state'] }],
    });
    expect(migrationScenarios(map)).toEqual([
      {
        table: 'dossiers',
        workflowKey: 'cycle',
        stateColumn: 'state',
        from: 'ouvert',
        expected: 'en_cours',
        closed: false,
      },
      {
        table: 'dossiers',
        workflowKey: 'cycle',
        stateColumn: 'state',
        from: 'clos',
        expected: 'clos',
        closed: true,
      },
    ]);
  });
});
