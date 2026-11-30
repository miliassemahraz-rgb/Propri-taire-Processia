import {
  APP_ELEMENT_KINDS,
  applyAppChangeSet,
  AppModelSchema,
  appElementsAffectedBy,
  checkAppCoherence,
  diffAppModel,
  emptyAppModel,
  isEmptyAppDiff,
  parseAppModel,
  type Activity,
  type AppElement,
  type AppModel,
  type BusinessModel,
} from '@processia/model';
import { buildPilotAppModel, PILOT_APP_PROCESSES } from '@processia/test-fixtures';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildPilotToBe } from '../testing/pilot-tobe.js';

/**
 * Critères de WP-28 sur le pilote, sans base de données : le modèle de l'application de P03 à
 * P06 et P10, écrit à la main, passe la cohérence ; `diffAppModel` est stable ; le modèle se
 * charge par un ChangeSet et fait un aller-retour JSON.
 */

let toBe: BusinessModel;
let app: AppModel;

beforeAll(async () => {
  toBe = await buildPilotToBe();
  app = buildPilotAppModel(toBe);
}, 240_000);

const all = (): AppElement[] => Object.values(app.elements);
const ofKind = (kind: AppElement['kind']): AppElement[] => all().filter((e) => e.kind === kind);

/** Macroprocessus (P03...) dont l'activité du TO-BE descend. */
function macroCodeOf(id: string): string | undefined {
  let el = toBe.elements[id];
  while (el?.kind === 'activity' && el.level !== 'macro') {
    el = toBe.elements[(el as Activity).parentId as string];
  }
  return el?.kind === 'activity' ? el.code : undefined;
}

describe('modèle de l’application du pilote (P03 à P06 et P10)', () => {
  it('critère : checkAppCoherence ne signale rien, liens avec le TO-BE vérifiés', () => {
    expect(checkAppCoherence(app, { toBe })).toEqual([]);
    expect(app.toBeVersion).toBe(toBe.version);
  });

  it('respecte le schéma et fait un aller-retour JSON sans perte', () => {
    expect(AppModelSchema.safeParse(app).success).toBe(true);
    expect(parseAppModel(JSON.parse(JSON.stringify(app)))).toEqual({ ok: true, model: app });
  });

  it('couvre les douze concepts du méta-modèle', () => {
    for (const kind of APP_ELEMENT_KINDS) {
      expect(ofKind(kind).length, kind).toBeGreaterThan(0);
    }
    expect(ofKind('app_branding')).toHaveLength(1);
    expect(ofKind('app_entity')).toHaveLength(7);
    expect(ofKind('app_role')).toHaveLength(6);
  });

  it('fait descendre chaque élément du TO-BE et couvre les cinq processus du périmètre', () => {
    const covered = new Set<string>();
    for (const el of all()) {
      if (el.kind !== 'app_branding') expect(el.provenance.rationale, el.code).toBeDefined();
      for (const id of el.fromIds) {
        expect(toBe.elements[id], `${el.code} -> ${id}`).toBeDefined();
        const macro = macroCodeOf(id);
        if (macro !== undefined) covered.add(macro);
      }
    }
    for (const code of PILOT_APP_PROCESSES) expect(covered.has(code), code).toBe(true);
    // Rien ne vient des processus hors périmètre de l'application : P07 à P09, P11 à P14 sont ignorés
    // sauf la conservation (P13), qui fonde les durées de conservation.
    expect([...covered].sort()).toEqual(['P03', 'P04', 'P05', 'P06', 'P10', 'P13'].sort());
  });

  it('applique PO-314 : double facteur pour les collaborateurs, mot de passe seul pour le client', () => {
    const roles = ofKind('app_role') as Extract<AppElement, { kind: 'app_role' }>[];
    expect(roles.map((r) => [r.key, r.external, r.authentication]).sort()).toEqual(
      [
        ['administrateur', false, 'password_totp'],
        ['assistant_administratif', false, 'password_totp'],
        ['chef_de_mission', false, 'password_totp'],
        ['client', true, 'password'],
        ['collaborateur_comptable', false, 'password_totp'],
        ['expert_comptable', false, 'password_totp'],
      ].sort(),
    );
  });

  it('retrouve les éléments touchés quand le TO-BE évolue (relances clients)', () => {
    const relances = Object.values(toBe.elements).find(
      (e) => e.kind === 'activity' && e.code === 'P04.2',
    );
    const affected = appElementsAffectedBy(app, [relances?.id as string]);
    expect(affected.map((e) => e.code)).toContain('ENT-04');
    expect(affected.map((e) => e.kind)).toContain('app_workflow');
  });

  it('est déterministe : deux constructions donnent le même modèle', () => {
    expect(buildPilotAppModel(toBe)).toEqual(app);
  });

  it('critère : diffAppModel est stable (même entrée, même sortie, ordre déterministe)', () => {
    const empty = emptyAppModel(app.missionId);
    const first = diffAppModel(empty, app);
    expect(first.added).toHaveLength(all().length);
    expect(first.removed).toEqual([]);
    expect(first.toBeVersion).toEqual({ from: 0, to: toBe.version });
    const json = JSON.stringify(first);
    expect(JSON.stringify(diffAppModel(empty, app))).toBe(json);
    // L'ordre d'insertion des éléments ne change rien.
    const reversed: AppModel = {
      ...app,
      elements: Object.fromEntries(Object.entries(app.elements).reverse()),
    };
    expect(JSON.stringify(diffAppModel(empty, reversed))).toBe(json);
    // Ordre : types dans l'ordre de dépendance, puis codes en ordre naturel.
    const order = first.added.map((e) => e.kind);
    const rank = (k: string): number =>
      [
        'app_branding',
        'app_role',
        'app_entity',
        'app_document_type',
        'app_retention',
        'app_workflow',
        'app_rule',
        'app_permission',
        'app_screen',
        'app_notification',
        'app_indicator',
        'app_exception',
      ].indexOf(k);
    expect(order.map(rank)).toEqual([...order.map(rank)].sort((a, b) => a - b));
    expect(isEmptyAppDiff(diffAppModel(app, app))).toBe(true);
  });

  it('se charge par un ChangeSet et le résultat est celui de la fixture', () => {
    const res = applyAppChangeSet(emptyAppModel(app.missionId), {
      baseVersion: 0,
      ops: [
        ...all().map((element) => ({ op: 'add' as const, element })),
        { op: 'set_to_be_version' as const, version: toBe.version },
      ],
      cause: 'proposal',
      summary: 'Modèle du pilote',
    });
    if (!res.ok) throw new Error(JSON.stringify(res.errors.slice(0, 5), null, 2));
    expect(res.model.elements).toEqual(app.elements);
    expect(res.warnings.filter((w) => w.severity === 'error')).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it('une modification du pilote ne produit que la différence attendue', () => {
    const entity = all().find((e) => e.kind === 'app_entity' && e.key === 'relance');
    if (entity?.kind !== 'app_entity') throw new Error('objet attendu');
    const res = applyAppChangeSet(app, {
      baseVersion: 1,
      ops: [
        {
          op: 'update',
          id: entity.id,
          set: {
            fields: [
              ...entity.fields,
              { key: 'cout', label: 'Coût', type: 'amount', required: false },
            ],
          },
        },
      ],
      cause: 'dialogue_edit',
      summary: 'Ajout du coût d’une relance',
    });
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(res.diff.added).toEqual([]);
    expect(res.diff.modified).toMatchObject([
      {
        code: entity.code,
        content: true,
        items: [{ collection: 'fields', key: 'cout', change: 'added' }],
      },
    ]);
    expect(res.warnings).toEqual([]);
  });
});
