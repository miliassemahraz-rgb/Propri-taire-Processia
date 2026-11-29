import { describe, expect, it } from 'vitest';
import {
  buildActivity,
  buildFinding,
  buildModel,
  buildOptimisation,
  resetTestIds,
  type MatrixPoint,
} from '@processia/model';
import {
  formatRange,
  MATRIX_BOX,
  optimisationPreview,
  placePoints,
  relationsOf,
  shortCode,
  untreatedConfirmedFindings,
} from './optimisations';

const point = (code: string, gain: number, effort: number): MatrixPoint => ({
  id: code,
  code,
  label: code,
  gain,
  effort,
  quickWin: gain >= 4 && effort <= 2,
});

describe('placePoints', () => {
  it('place l’effort en colonne et le gain en ligne, le gain augmentant vers le haut', () => {
    const [low, high] = placePoints([point('OPT-01', 1, 1), point('OPT-02', 5, 5)]);
    expect(high!.cx).toBeGreaterThan(low!.cx);
    expect(high!.cy).toBeLessThan(low!.cy);
    const { left, right, top, bottom } = MATRIX_BOX;
    for (const p of [low!, high!]) {
      expect(p.cx).toBeGreaterThan(left);
      expect(p.cx).toBeLessThan(right);
      expect(p.cy).toBeGreaterThan(top);
      expect(p.cy).toBeLessThan(bottom);
    }
  });

  it('répartit les points d’une même case sans les superposer', () => {
    const placed = placePoints([
      point('OPT-01', 3, 2),
      point('OPT-02', 3, 2),
      point('OPT-03', 3, 2),
    ]);
    const spots = new Set(placed.map((p) => `${p.cx}:${p.cy}`));
    expect(spots.size).toBe(3);
    expect(placed.every((p) => p.gain === 3 && p.effort === 2)).toBe(true);
  });

  it('conserve les notes : le tableau et le dessin lisent les mêmes valeurs', () => {
    const points = [point('OPT-01', 4, 1), point('OPT-02', 2, 3)];
    expect(placePoints(points).map(({ code, gain, effort }) => ({ code, gain, effort }))).toEqual(
      points.map(({ code, gain, effort }) => ({ code, gain, effort })),
    );
  });
});

describe('formats', () => {
  it('formate une fourchette ou une valeur seule', () => {
    expect(formatRange({ low: 720, high: 4320, unit: '€/an' })).toBe('720 – 4 320 €/an');
    expect(formatRange({ low: 5, high: 5, unit: 'h/an' })).toBe('5 h/an');
    expect(formatRange(undefined)).toBeNull();
  });

  it('extrait le numéro court d’un code', () => {
    expect(shortCode('OPT-07')).toBe('07');
  });
});

describe('relations et aperçu', () => {
  it('relationsOf donne les dépendances et les dépendantes par code', () => {
    resetTestIds();
    const a = buildOptimisation({ code: 'OPT-01' });
    const b = buildOptimisation({ code: 'OPT-02', dependsOn: [a.id] });
    expect(relationsOf([a, b], a)).toEqual({ dependsOn: [], requiredBy: ['OPT-02'] });
    expect(relationsOf([a, b], b)).toEqual({ dependsOn: ['OPT-01'], requiredBy: [] });
  });

  it('untreatedConfirmedFindings ignore les constats déjà traités ou non confirmés', () => {
    resetTestIds();
    const macro = buildActivity({ level: 'macro' });
    const treated = buildFinding({ location: [macro.id], status: { value: 'confirmed' } });
    const open = buildFinding({ location: [macro.id], status: { value: 'confirmed' } });
    const hypothesis = buildFinding({ location: [macro.id], status: { value: 'hypothesis' } });
    const o = buildOptimisation({ findingIds: [treated.id] });
    const model = buildModel([macro, treated, open, hypothesis, o]);
    expect(untreatedConfirmedFindings(model)).toBe(1);
    expect(untreatedConfirmedFindings(null)).toBe(0);
  });

  it('optimisationPreview applique le ChangeSet de l’optimisation à une copie du modèle', () => {
    resetTestIds();
    const macro = buildActivity({ level: 'macro' });
    const proc = buildActivity({ level: 'process', parentId: macro.id });
    const task = buildActivity({ level: 'task', parentId: proc.id, label: 'Avant' });
    const o = buildOptimisation({
      changeSet: {
        baseVersion: 1,
        cause: 'optimisation',
        summary: 'Renommer',
        ops: [{ op: 'update', id: task.id, set: { label: 'Après' } }],
      },
      touchedElementIds: [task.id],
    });
    const model = buildModel([macro, proc, task, o]);
    const preview = optimisationPreview(model, o);
    expect(preview?.after.elements[task.id]?.label).toBe('Après');
    expect(model.elements[task.id]?.label).toBe('Avant');
    expect(preview?.diagrams).toEqual([`L2:${proc.id}`]);
  });
});
