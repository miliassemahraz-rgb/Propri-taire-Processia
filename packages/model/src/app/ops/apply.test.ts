import { beforeEach, describe, expect, it } from 'vitest';
import { sequentialIdGenerator } from '../../ids.js';
import type { AppChangeSet } from '../schema/change-set.js';
import { AppModelSchema } from '../schema/app-model.js';
import {
  appProvenance,
  buildAppEntity,
  buildAppRole,
  buildAppScreen,
  resetAppTestIds,
} from '../testing/factories.js';
import { smallModel } from '../testing/small-model.js';
import { applyAppChangeSet } from './apply.js';

const opts = {
  newId: sequentialIdGenerator(0x99),
  at: '2026-12-02T10:00:00.000Z',
  userId: 'user-1',
};

function cs(model: { version: number }, ops: AppChangeSet['ops']): AppChangeSet {
  return { baseVersion: model.version, ops, cause: 'manual_edit', summary: 'test' };
}

beforeEach(() => resetAppTestIds());

describe('applyAppChangeSet', () => {
  it('ajoute un élément : version + 1, meta, code attribué et différence', () => {
    const { model } = smallModel();
    const entity = buildAppEntity({ id: 'tmp:1', key: 'piece', label: 'Pièce', code: '~1' });
    const res = applyAppChangeSet(model, cs(model, [{ op: 'add', element: entity }]), opts);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(res.model.version).toBe(model.version + 1);
    expect(model.version).toBe(1); // le modèle d'origine n'est pas modifié
    expect(res.diff.added).toHaveLength(1);
    const added = Object.values(res.model.elements).find(
      (e) => e.kind === 'app_entity' && e.key === 'piece',
    );
    expect(added?.code).toBe('ENT-02');
    expect(added?.meta).toEqual({ createdInVersion: 2, updatedInVersion: 2 });
    expect(AppModelSchema.safeParse(res.model).success).toBe(true);
  });

  it('résout les identifiants temporaires dans les références entre éléments ajoutés', () => {
    const { model } = smallModel();
    const entity = buildAppEntity({ id: 'tmp:1', key: 'piece', code: '~1' });
    const screen = buildAppScreen({
      id: 'tmp:2',
      key: 'pieces',
      code: '~2',
      entityId: 'tmp:1',
      roleIds: [Object.keys(model.elements)[0] as string],
      fromIds: [],
    });
    const res = applyAppChangeSet(
      model,
      cs(model, [
        { op: 'add', element: entity },
        { op: 'add', element: screen },
      ]),
      opts,
    );
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    const created = Object.values(res.model.elements).find(
      (e) => e.kind === 'app_screen' && e.key === 'pieces',
    );
    const createdEntity = Object.values(res.model.elements).find(
      (e) => e.kind === 'app_entity' && e.key === 'piece',
    );
    expect(created?.kind === 'app_screen' && created.entityId).toBe(createdEntity?.id);
  });

  it('refuse un identifiant temporaire inconnu ou dupliqué', () => {
    const { model } = smallModel();
    const a = buildAppEntity({ id: 'tmp:1', key: 'a', code: '~1' });
    const b = buildAppEntity({ id: 'tmp:1', key: 'b', code: '~2' });
    const dup = applyAppChangeSet(
      model,
      cs(model, [
        { op: 'add', element: a },
        { op: 'add', element: b },
      ]),
      opts,
    );
    expect(dup).toMatchObject({ ok: false, errors: [{ code: 'DUPLICATE_TEMP_ID' }] });
    const screen = buildAppScreen({ id: 'tmp:2', code: '~3', entityId: 'tmp:9' });
    const unknown = applyAppChangeSet(model, cs(model, [{ op: 'add', element: screen }]), opts);
    expect(unknown).toMatchObject({ ok: false, errors: [{ code: 'UNKNOWN_TEMP_ID' }] });
  });

  it('refuse un ChangeSet parti d’une autre version', () => {
    const { model } = smallModel();
    const res = applyAppChangeSet(model, { ...cs(model, []), baseVersion: 0 }, opts);
    expect(res).toMatchObject({ ok: false, errors: [{ code: 'STALE_BASE_VERSION' }] });
  });

  it('refuse un élément qui ne respecte pas son schéma', () => {
    const { model } = smallModel();
    const bad = { ...buildAppEntity({ id: 'tmp:1', code: '~1' }), key: 'Mauvaise Clé' };
    const res = applyAppChangeSet(model, cs(model, [{ op: 'add', element: bad }]), opts);
    expect(res).toMatchObject({ ok: false, errors: [{ code: 'SCHEMA_VIOLATION', path: 'key' }] });
  });

  it('exige une justification pour une hypothèse et refuse de créer un élément validé', () => {
    const { model } = smallModel();
    const noReason = buildAppEntity({
      id: 'tmp:1',
      code: '~1',
      status: 'hypothesis',
      rationale: null,
    });
    expect(
      applyAppChangeSet(model, cs(model, [{ op: 'add', element: noReason }]), opts),
    ).toMatchObject({ ok: false });
    const validated = buildAppEntity({ id: 'tmp:1', code: '~1', status: 'validated' });
    expect(
      applyAppChangeSet(model, cs(model, [{ op: 'add', element: validated }]), opts),
    ).toMatchObject({ ok: false, errors: [{ code: 'FORBIDDEN_TRANSITION' }] });
  });

  it('modifie un élément : sous-éléments remplacés, champs immuables refusés, code dupliqué refusé', () => {
    const { model, ids } = smallModel();
    const entity = model.elements[ids.entity as string];
    if (entity?.kind !== 'app_entity') throw new Error('objet attendu');
    const res = applyAppChangeSet(
      model,
      cs(model, [
        {
          op: 'update',
          id: entity.id,
          set: {
            fields: [
              ...entity.fields,
              { key: 'siren', label: 'SIREN', type: 'text', required: true },
            ],
          },
        },
      ]),
      opts,
    );
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    const updated = res.model.elements[entity.id];
    expect(updated?.kind === 'app_entity' && updated.fields.map((f) => f.key)).toEqual([
      'nom',
      'montant',
      'siren',
    ]);
    expect(updated?.meta.updatedInVersion).toBe(2);
    expect(res.diff.modified[0]?.items).toEqual([
      { collection: 'fields', key: 'siren', change: 'added' },
    ]);

    const immutable = applyAppChangeSet(
      model,
      cs(model, [{ op: 'update', id: entity.id, set: { kind: 'app_role' } }]),
      opts,
    );
    expect(immutable).toMatchObject({ ok: false, errors: [{ code: 'IMMUTABLE_FIELD' }] });

    const other = model.elements[ids.role as string];
    const dup = applyAppChangeSet(
      model,
      cs(model, [{ op: 'update', id: entity.id, set: { code: other?.code } }]),
      opts,
    );
    expect(dup).toMatchObject({ ok: false, errors: [{ code: 'DUPLICATE_CODE' }] });
  });

  it('un élément validé qui change de contenu redevient confirmé, sauf pour un simple libellé de tag', () => {
    const { model, ids } = smallModel();
    const id = ids.entity as string;
    const validated = {
      ...model,
      elements: {
        ...model.elements,
        [id]: {
          ...(model.elements[id] as ReturnType<typeof buildAppEntity>),
          status: { value: 'validated' as const, validatedInSubmission: 'sub-1' },
        },
      },
    };
    const tags = applyAppChangeSet(
      validated,
      cs(validated, [{ op: 'update', id, set: { tags: ['x'] } }]),
      opts,
    );
    if (!tags.ok) throw new Error(JSON.stringify(tags.errors));
    expect(tags.model.elements[id]?.status.value).toBe('validated');
    const label = applyAppChangeSet(
      validated,
      cs(validated, [{ op: 'update', id, set: { label: 'Autre' } }]),
      opts,
    );
    if (!label.ok) throw new Error(JSON.stringify(label.errors));
    expect(label.model.elements[id]?.status).toMatchObject({
      value: 'confirmed',
      changedAfterValidation: { version: 2 },
    });
  });

  it('retire un élément non référencé, refuse de retirer un élément référencé', () => {
    const { model, ids } = smallModel();
    const free = applyAppChangeSet(
      model,
      cs(model, [{ op: 'remove', id: ids.list as string }]),
      opts,
    );
    if (!free.ok) throw new Error(JSON.stringify(free.errors));
    expect((ids.list as string) in free.model.elements).toBe(false);
    expect(free.diff.removed.map((e) => e.id)).toEqual([ids.list]);

    const blocked = applyAppChangeSet(
      model,
      cs(model, [{ op: 'remove', id: ids.role as string }]),
      opts,
    );
    expect(blocked).toMatchObject({ ok: false });
    if (!blocked.ok) {
      expect(blocked.errors.map((e) => e.code)).toContain('REFERENCED_ELEMENT');
    }
    // Retirer l'objet avec tout ce qui le référence dans le même ChangeSet est accepté.
    const all = applyAppChangeSet(
      model,
      cs(model, [
        { op: 'remove', id: ids.list as string },
        { op: 'remove', id: ids.permission as string },
        { op: 'remove', id: ids.clientPermission as string },
        { op: 'remove', id: ids.workflow as string },
        { op: 'remove', id: ids.entity as string },
      ]),
      opts,
    );
    expect(all.ok).toBe(true);
  });

  it('refuse une opération sur un élément inconnu', () => {
    const { model } = smallModel();
    const res = applyAppChangeSet(
      model,
      cs(model, [{ op: 'remove', id: '01900000-0099-7000-8000-00000000ffff' }]),
      opts,
    );
    expect(res).toMatchObject({ ok: false, errors: [{ code: 'UNKNOWN_ELEMENT' }] });
  });

  it('refuse une référence vers un élément inconnu', () => {
    const { model } = smallModel();
    const screen = buildAppScreen({
      id: 'tmp:1',
      code: '~1',
      entityId: '01900000-0099-7000-8000-00000000ffff',
    });
    const res = applyAppChangeSet(model, cs(model, [{ op: 'add', element: screen }]), opts);
    expect(res).toMatchObject({
      ok: false,
      errors: [{ code: 'UNKNOWN_REFERENCE', path: 'entityId' }],
    });
  });

  it('transitions de statut : hypothèse confirmée, rejetée, archivée dans rejectedHypotheses', () => {
    const { model } = smallModel();
    const hyp = buildAppRole({
      id: 'tmp:1',
      key: 'assistant',
      code: '~1',
      status: 'hypothesis',
      author: 'ai',
    });
    const hyp2 = buildAppRole({
      id: 'tmp:2',
      key: 'stagiaire',
      code: '~2',
      status: 'hypothesis',
      author: 'ai',
    });
    const added = applyAppChangeSet(
      model,
      cs(model, [
        { op: 'add', element: hyp },
        { op: 'add', element: hyp2 },
      ]),
      { ...opts, actor: 'ai' },
    );
    if (!added.ok) throw new Error(JSON.stringify(added.errors));
    const [first, second] = added.diff.added;
    const decided = applyAppChangeSet(
      added.model,
      cs(added.model, [
        { op: 'set_status', id: first?.id as string, status: 'confirmed' },
        { op: 'reject_hypothesis', id: second?.id as string, reason: 'Hors périmètre' },
      ]),
      { ...opts, actor: 'consultant' },
    );
    if (!decided.ok) throw new Error(JSON.stringify(decided.errors));
    expect(decided.model.elements[first?.id as string]?.status.value).toBe('confirmed');
    expect((second?.id as string) in decided.model.elements).toBe(false);
    expect(decided.model.rejectedHypotheses).toMatchObject([
      { by: 'user-1', reason: 'Hors périmètre', element: { id: second?.id } },
    ]);
    // Un élément confirmé ne peut plus être rejeté comme hypothèse.
    const again = applyAppChangeSet(
      decided.model,
      cs(decided.model, [{ op: 'reject_hypothesis', id: first?.id as string }]),
      opts,
    );
    expect(again).toMatchObject({ ok: false, errors: [{ code: 'NOT_A_HYPOTHESIS' }] });
    // Seul le validateur valide, et l'IA ne confirme pas.
    const byAi = applyAppChangeSet(
      added.model,
      cs(added.model, [{ op: 'set_status', id: first?.id as string, status: 'confirmed' }]),
      { ...opts, actor: 'ai' },
    );
    expect(byAi).toMatchObject({ ok: false, errors: [{ code: 'FORBIDDEN_TRANSITION' }] });
  });

  it('change la version du TO-BE de référence', () => {
    const { model } = smallModel();
    const res = applyAppChangeSet(
      model,
      {
        baseVersion: 1,
        ops: [{ op: 'set_to_be_version', version: 7 }],
        cause: 'to_be_sync',
        summary: 'x',
      },
      opts,
    );
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(res.model.toBeVersion).toBe(7);
    expect(res.diff.toBeVersion).toEqual({ from: 1, to: 7 });
  });

  it('ne renvoie en avertissements que les constats nouveaux', () => {
    const { model } = smallModel();
    const orphan = buildAppRole({
      id: 'tmp:1',
      key: 'observateur',
      code: '~1',
      fromIds: [],
      rationale: 'Besoin de la plateforme',
    });
    const res = applyAppChangeSet(model, cs(model, [{ op: 'add', element: orphan }]), opts);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(res.warnings.map((w) => w.code)).toEqual(['ROLE_WITHOUT_SCREEN']);
  });

  it('est déterministe : mêmes entrées, même sortie, sans muter le modèle', () => {
    const { model } = smallModel();
    const before = JSON.stringify(model);
    const entity = buildAppEntity({ id: 'tmp:1', key: 'piece', code: '~1' });
    const set = cs(model, [{ op: 'add', element: entity }]);
    const a = applyAppChangeSet(model, set);
    const b = applyAppChangeSet(model, set);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(model)).toBe(before);
    expect(appProvenance().at).toBeDefined();
  });
});
