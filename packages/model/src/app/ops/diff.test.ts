import { beforeEach, describe, expect, it } from 'vitest';
import type { AppModel } from '../schema/app-model.js';
import { appTestId, buildAppEntity, resetAppTestIds } from '../testing/factories.js';
import { smallModel } from '../testing/small-model.js';
import { applyAppChangeSet } from './apply.js';
import { diffAppModel, isEmptyAppDiff } from './diff.js';

beforeEach(() => resetAppTestIds());

function reversed(model: AppModel): AppModel {
  return { ...model, elements: Object.fromEntries(Object.entries(model.elements).reverse()) };
}

describe('diffAppModel', () => {
  it('ne trouve rien entre un modèle et lui-même', () => {
    const { model } = smallModel();
    const diff = diffAppModel(model, model);
    expect(isEmptyAppDiff(diff)).toBe(true);
    expect(diff).toEqual({ added: [], removed: [], modified: [], toBeVersion: null });
  });

  it('liste les éléments ajoutés et retirés avec de quoi les afficher', () => {
    const { model, ids } = smallModel();
    const extra = buildAppEntity({ id: appTestId(), key: 'piece', label: 'Pièce', code: 'ENT-02' });
    const grown = { ...model, elements: { ...model.elements, [extra.id]: extra } };
    expect(diffAppModel(model, grown).added).toEqual([
      { id: extra.id, kind: 'app_entity', code: 'ENT-02', label: 'Pièce' },
    ]);
    expect(diffAppModel(grown, model).removed).toEqual([
      { id: extra.id, kind: 'app_entity', code: 'ENT-02', label: 'Pièce' },
    ]);
    const { [ids.list as string]: _gone, ...rest } = model.elements;
    expect(diffAppModel(model, { ...model, elements: rest }).removed.map((e) => e.id)).toEqual([
      ids.list,
    ]);
  });

  it('détaille les champs, états et transitions ajoutés, retirés ou modifiés', () => {
    const { model, ids } = smallModel();
    const entity = model.elements[ids.entity as string];
    const workflow = model.elements[ids.workflow as string];
    if (entity?.kind !== 'app_entity' || workflow?.kind !== 'app_workflow')
      throw new Error('types');
    const next: AppModel = {
      ...model,
      elements: {
        ...model.elements,
        [entity.id]: {
          ...entity,
          fields: [
            { key: 'nom', label: 'Raison sociale', type: 'text', required: true },
            { key: 'siren', label: 'SIREN', type: 'text', required: true },
          ],
        },
        [workflow.id]: {
          ...workflow,
          states: [...workflow.states, { key: 'archive', label: 'Archivé', final: true }],
          transitions: [],
        },
      },
    };
    const diff = diffAppModel(model, next);
    expect(diff.modified.map((m) => m.code)).toEqual(['ENT-01', 'WFL-01']);
    const e = diff.modified[0];
    expect(e?.fields).toEqual(['fields']);
    expect(e?.content).toBe(true);
    expect(e?.items).toEqual([
      { collection: 'fields', key: 'montant', change: 'removed' },
      { collection: 'fields', key: 'nom', change: 'modified', fields: ['label'] },
      { collection: 'fields', key: 'siren', change: 'added' },
    ]);
    expect(diff.modified[1]?.items).toEqual([
      { collection: 'states', key: 'archive', change: 'added' },
      { collection: 'transitions', key: 'clore', change: 'removed' },
    ]);
  });

  it('distingue un changement de contenu d’un simple changement de statut', () => {
    const { model, ids } = smallModel();
    const res = applyAppChangeSet(model, {
      baseVersion: 1,
      ops: [{ op: 'update', id: ids.entity as string, set: { tags: ['revu'] } }],
      cause: 'manual_edit',
      summary: 'tag',
    });
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(res.diff.modified).toMatchObject([{ fields: ['tags'], content: false, items: [] }]);
  });

  it('signale le changement de version du TO-BE de référence', () => {
    const { model } = smallModel();
    expect(diffAppModel(model, { ...model, toBeVersion: 4 }).toBeVersion).toEqual({
      from: 1,
      to: 4,
    });
  });

  it('est stable : même entrée, même sortie, quel que soit l’ordre d’insertion', () => {
    const { model, ids } = smallModel();
    const entity = model.elements[ids.entity as string];
    if (entity?.kind !== 'app_entity') throw new Error('objet attendu');
    const branding = model.elements[ids.branding as string];
    if (branding?.kind !== 'app_branding') throw new Error('charte attendue');
    const extra = buildAppEntity({ id: appTestId(), key: 'piece', code: 'ENT-02' });
    const next: AppModel = {
      ...model,
      version: 2,
      elements: {
        ...model.elements,
        [extra.id]: extra,
        [entity.id]: { ...entity, label: 'Dossier client' },
        [ids.branding as string]: { ...branding, appName: 'X' },
      },
    };
    const first = JSON.stringify(diffAppModel(model, next));
    expect(JSON.stringify(diffAppModel(model, next))).toBe(first);
    expect(JSON.stringify(diffAppModel(reversed(model), reversed(next)))).toBe(first);
    // Ordre : les types dans l'ordre de dépendance, puis les codes.
    const kinds = diffAppModel(model, next).modified.map((m) => m.kind);
    expect(kinds).toEqual(['app_branding', 'app_entity']);
  });

  it('classe les codes dans l’ordre naturel (ENT-2 avant ENT-10)', () => {
    const { model } = smallModel();
    const a = buildAppEntity({ id: appTestId(), key: 'a', code: 'ENT-10' });
    const b = buildAppEntity({ id: appTestId(), key: 'b', code: 'ENT-2' });
    const next = { ...model, elements: { ...model.elements, [a.id]: a, [b.id]: b } };
    expect(diffAppModel(model, next).added.map((e) => e.code)).toEqual(['ENT-2', 'ENT-10']);
  });
});
