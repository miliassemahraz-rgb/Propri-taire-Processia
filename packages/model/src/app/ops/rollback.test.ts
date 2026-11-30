import { describe, expect, it } from 'vitest';
import { AppModelSchema } from '../schema/app-model.js';
import { buildAppEntity, appTestId } from '../testing/factories.js';
import { smallModel } from '../testing/small-model.js';
import { applyAppChangeSet } from './apply.js';
import { buildAppRollback } from './rollback.js';

describe('buildAppRollback', () => {
  it('rend le contenu de la version cible dans une nouvelle version', () => {
    const { model: v1, ids } = smallModel();
    const extra = buildAppEntity({ id: 'tmp:1', key: 'piece', code: '~1' });
    const v2res = applyAppChangeSet(v1, {
      baseVersion: 1,
      ops: [
        { op: 'add', element: extra },
        { op: 'update', id: ids.entity as string, set: { label: 'Dossier renommé' } },
      ],
      cause: 'manual_edit',
      summary: 's',
    });
    if (!v2res.ok) throw new Error(JSON.stringify(v2res.errors));
    const v2 = v2res.model;

    const { model, diff } = buildAppRollback(v2, v1, { at: '2026-12-03T08:00:00.000Z' });
    expect(model.version).toBe(3);
    expect(AppModelSchema.safeParse(model).success).toBe(true);
    expect(Object.keys(model.elements).sort()).toEqual(Object.keys(v1.elements).sort());
    expect(model.elements[ids.entity as string]?.label).toBe(
      v1.elements[ids.entity as string]?.label,
    );
    expect(diff.removed).toHaveLength(1);
    expect(diff.modified.map((m) => m.id)).toEqual([ids.entity]);
    // Les éléments inchangés gardent leurs métadonnées.
    expect(model.elements[ids.role as string]).toEqual(v2.elements[ids.role as string]);
    expect(model.elements[ids.entity as string]?.meta.updatedInVersion).toBe(3);
  });

  it('un élément validé dont le contenu est restauré redevient confirmé ; les rejets restent archivés', () => {
    const { model: v1, ids } = smallModel();
    const id = ids.entity as string;
    const validated = {
      ...v1,
      elements: {
        ...v1.elements,
        [id]: {
          ...(v1.elements[id] as ReturnType<typeof buildAppEntity>),
          status: { value: 'validated' as const, validatedInSubmission: 'sub' },
        },
      },
    };
    const head = {
      ...v1,
      version: 2,
      rejectedHypotheses: [
        {
          element: buildAppEntity({ id: appTestId(), status: 'hypothesis' }),
          by: 'user-1',
          at: '2026-12-02T10:00:00.000Z',
        },
      ],
      elements: {
        ...v1.elements,
        [id]: { ...(v1.elements[id] as ReturnType<typeof buildAppEntity>), label: 'Modifié' },
      },
    };
    const { model } = buildAppRollback(head, validated, { at: '2026-12-03T08:00:00.000Z' });
    expect(model.elements[id]?.status).toMatchObject({
      value: 'confirmed',
      changedAfterValidation: { version: 3 },
    });
    expect(model.rejectedHypotheses).toHaveLength(1);
  });
});
