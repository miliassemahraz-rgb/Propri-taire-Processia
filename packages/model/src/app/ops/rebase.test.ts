import { describe, expect, it } from 'vitest';
import { smallModel } from '../testing/small-model.js';
import type { AppChangeSet } from '../schema/change-set.js';
import { diffAppModel, type AppModelDiff } from './diff.js';
import { rebaseAppChangeSet, TO_BE_VERSION_CONFLICT } from './rebase.js';

const base = smallModel();

function intervening(touched: string[], toBeVersion = false): AppModelDiff {
  const { model } = base;
  const next = {
    ...model,
    version: 2,
    toBeVersion: toBeVersion ? 5 : model.toBeVersion,
    elements: Object.fromEntries(
      Object.entries(model.elements).map(([id, el]) => [
        id,
        touched.includes(id) ? { ...el, label: `${el.label} (modifié)` } : el,
      ]),
    ),
  };
  return diffAppModel(model, next);
}

const csOf = (ops: AppChangeSet['ops']): AppChangeSet => ({
  baseVersion: 1,
  ops,
  cause: 'dialogue_edit',
  summary: 's',
});

describe('rebaseAppChangeSet', () => {
  const { ids } = base;
  const role = ids.role as string;
  const entity = ids.entity as string;

  it('accepte un ChangeSet qui touche d’autres éléments que les versions intercalées', () => {
    const r = rebaseAppChangeSet(
      csOf([{ op: 'update', id: entity, set: { label: 'X' } }]),
      [intervening([role])],
      2,
    );
    expect(r).toEqual({
      ok: true,
      cs: { ...csOf([{ op: 'update', id: entity, set: { label: 'X' } }]), baseVersion: 2 },
    });
  });

  it('refuse un ChangeSet qui modifie, décide ou retire un élément déjà touché', () => {
    const diffs = [intervening([role])];
    for (const op of [
      { op: 'update', id: role, set: { label: 'X' } },
      { op: 'set_status', id: role, status: 'confirmed' },
      { op: 'remove', id: role },
    ] as const) {
      expect(rebaseAppChangeSet(csOf([op]), diffs, 2)).toEqual({ ok: false, conflicts: [role] });
    }
  });

  it('un ajout ne provoque jamais de conflit ; la version du TO-BE de référence si', () => {
    const add = { op: 'set_to_be_version', version: 9 } as const;
    expect(rebaseAppChangeSet(csOf([add]), [intervening([])], 2).ok).toBe(true);
    expect(rebaseAppChangeSet(csOf([add]), [intervening([], true)], 2)).toEqual({
      ok: false,
      conflicts: [TO_BE_VERSION_CONFLICT],
    });
  });
});
