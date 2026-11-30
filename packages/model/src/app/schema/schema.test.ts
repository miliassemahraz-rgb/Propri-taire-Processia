import { beforeEach, describe, expect, it } from 'vitest';
import { parseAppModel, emptyAppModel } from '../parse.js';
import { buildAppEntity, buildAppRole, resetAppTestIds } from '../testing/factories.js';
import { smallModel } from '../testing/small-model.js';
import { AppModelSchema } from './app-model.js';
import { AppChangeSetSchema } from './change-set.js';
import { AppEntitySchema, AppRoleSchema } from './elements.js';
import { APP_ELEMENT_KINDS, APP_KIND_ORDER } from './kinds.js';

beforeEach(() => resetAppTestIds());

describe('schémas du modèle de l’application', () => {
  it('valide un modèle complet et son aller-retour JSON', () => {
    const { model } = smallModel();
    expect(AppModelSchema.safeParse(model).success).toBe(true);
    const parsed = parseAppModel(JSON.parse(JSON.stringify(model)));
    expect(parsed).toEqual({ ok: true, model });
  });

  it('couvre les douze types du méta-modèle, chacun dans l’ordre de dépendance', () => {
    expect(APP_ELEMENT_KINDS).toHaveLength(12);
    expect([...APP_KIND_ORDER].sort()).toEqual([...APP_ELEMENT_KINDS].sort());
  });

  it('refuse un champ inconnu (objets stricts) et une clé technique mal formée', () => {
    const entity = buildAppEntity({ id: '01900000-0028-7000-8000-0000000000aa' });
    expect(AppEntitySchema.safeParse({ ...entity, extra: 1 }).success).toBe(false);
    expect(AppEntitySchema.safeParse({ ...entity, key: 'Dossier Client' }).success).toBe(false);
    expect(
      AppEntitySchema.safeParse({
        ...entity,
        fields: [{ key: 'x', label: 'X', type: 'inconnu', required: true }],
      }).success,
    ).toBe(false);
  });

  it('applique les règles de provenance et de statut du modèle métier', () => {
    const role = buildAppRole({ id: '01900000-0028-7000-8000-0000000000aa' });
    const { rationale: _r, ...noRationale } = role.provenance;
    expect(
      AppRoleSchema.safeParse({ ...role, status: { value: 'hypothesis' }, provenance: noRationale })
        .success,
    ).toBe(false);
    expect(AppRoleSchema.safeParse({ ...role, status: { value: 'extracted' } }).success).toBe(
      false,
    );
    expect(AppRoleSchema.safeParse({ ...role, status: { value: 'hypothesis' } }).success).toBe(
      true,
    );
    // fromIds est obligatoire et ne porte que des UUID persistants.
    const { fromIds: _f, ...noFrom } = role;
    expect(AppRoleSchema.safeParse(noFrom).success).toBe(false);
    expect(AppRoleSchema.safeParse({ ...role, fromIds: ['tmp:1'] }).success).toBe(false);
  });

  it('exige que la clé de la table soit l’id de l’élément', () => {
    const { model, ids } = smallModel();
    const bad = {
      ...model,
      elements: {
        ...model.elements,
        [ids.role as string]: { ...(model.elements[ids.client as string] as object) },
      },
    };
    expect(AppModelSchema.safeParse(bad).success).toBe(false);
  });

  it('valide les ChangeSets, identifiants temporaires compris', () => {
    const entity = buildAppEntity({ id: 'tmp:1' });
    expect(
      AppChangeSetSchema.safeParse({
        baseVersion: 0,
        ops: [
          { op: 'add', element: entity },
          { op: 'set_to_be_version', version: 2 },
        ],
        cause: 'proposal',
        summary: 'Proposition',
      }).success,
    ).toBe(true);
    expect(
      AppChangeSetSchema.safeParse({
        baseVersion: 0,
        ops: [{ op: 'explode' }],
        cause: 'proposal',
        summary: 's',
      }).success,
    ).toBe(false);
    expect(
      AppChangeSetSchema.safeParse({ baseVersion: 0, ops: [], cause: 'inconnue', summary: 's' })
        .success,
    ).toBe(false);
  });

  it('parseAppModel ne lève jamais d’exception', () => {
    expect(parseAppModel(null)).toMatchObject({ ok: false });
    expect(parseAppModel([])).toMatchObject({ ok: false });
    expect(parseAppModel({})).toMatchObject({ ok: false, errors: [{ path: 'schemaVersion' }] });
    expect(parseAppModel({ schemaVersion: 2 })).toMatchObject({ ok: false });
    expect(parseAppModel({ schemaVersion: 1, missionId: 'm' })).toMatchObject({ ok: false });
  });

  it('le modèle vide est la version 0', () => {
    expect(emptyAppModel('m')).toMatchObject({ version: 0, toBeVersion: 0, elements: {} });
  });
});
