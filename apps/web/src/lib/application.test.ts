import { describe, expect, it } from 'vitest';
import type { AppElement, AppModel, AppModelDiff } from '@processia/model';
import { diffLines, groupByKind, itemSummaries, statusCounts } from './application';

const element = (over: Record<string, unknown>): AppElement =>
  ({
    id: 'el_1',
    code: 'ENT-01',
    label: 'Facture',
    fromIds: [],
    status: { value: 'hypothesis' },
    ...over,
  }) as unknown as AppElement;

const model = (elements: AppElement[]): AppModel =>
  ({
    elements: Object.fromEntries(elements.map((e) => [e.id, e])),
  }) as unknown as AppModel;

describe('groupByKind', () => {
  it('regroupe par type dans l’ordre de dépendance et trie par code', () => {
    const groups = groupByKind(
      model([
        element({ id: 'a', kind: 'app_screen', code: 'SCR-02' }),
        element({ id: 'b', kind: 'app_role', code: 'ROL-01' }),
        element({ id: 'c', kind: 'app_screen', code: 'SCR-01' }),
      ]),
    );
    expect(groups.map((g) => g.kind)).toEqual(['app_role', 'app_screen']);
    expect(groups[1]?.elements.map((e) => e.code)).toEqual(['SCR-01', 'SCR-02']);
    expect(groupByKind(null)).toEqual([]);
  });
});

describe('statusCounts', () => {
  it('compte les hypothèses et les éléments décidés', () => {
    const counts = statusCounts(
      model([
        element({ id: 'a', kind: 'app_role' }),
        element({ id: 'b', kind: 'app_role', status: { value: 'confirmed' } }),
      ]),
    );
    expect(counts).toEqual({ total: 2, hypothesis: 1, confirmed: 1 });
  });
});

describe('itemSummaries', () => {
  it('liste les sous-éléments par propriété, sans fromIds', () => {
    const summaries = itemSummaries(
      element({
        kind: 'app_entity',
        fromIds: ['x'],
        fields: [{ key: 'amount', label: 'Montant' }, { key: 'due' }],
      }),
    );
    expect(summaries).toEqual([{ collection: 'fields', labels: ['Montant', 'due'] }]);
  });
});

describe('diffLines', () => {
  it('range ajoutés, modifiés avec contenu, supprimés', () => {
    const entry = { id: 'a', kind: 'app_role', code: 'ROL-01', label: 'Rôle' } as const;
    const diff = {
      added: [entry],
      removed: [{ ...entry, code: 'ROL-02' }],
      modified: [
        { ...entry, code: 'ROL-03', fields: ['label', 'meta'], content: true, items: [] },
        { ...entry, code: 'ROL-04', fields: ['status'], content: false, items: [] },
      ],
      toBeVersion: null,
    } as unknown as AppModelDiff;
    const lines = diffLines(diff);
    expect(lines.map((l) => `${l.change}:${l.code}`)).toEqual([
      'added:ROL-01',
      'modified:ROL-03',
      'removed:ROL-02',
    ]);
    expect(lines[1]?.fields).toEqual(['label']);
    expect(diffLines(null)).toEqual([]);
  });
});
