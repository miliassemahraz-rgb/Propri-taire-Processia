import { beforeEach, describe, expect, it } from 'vitest';
import type { Optimisation } from '../schema/optimisation.js';
import { buildModel, buildOptimisation, resetTestIds } from '../testing/index.js';
import { buildMatrix, dependencyChains, isQuickWin, toBeIssues } from './optimisations.js';

const opt = (
  code: string,
  gain: 1 | 2 | 3 | 4 | 5,
  effort: 1 | 2 | 3 | 4 | 5,
  extra: Partial<Optimisation> = {},
): Optimisation =>
  buildOptimisation({
    code,
    label: `Optimisation ${code}`,
    gain: { assumptions: [], formula: 'f', score: gain },
    effort: { score: effort, justification: 'j', drivers: ['engine_configuration'] },
    status: { value: 'confirmed' },
    ...extra,
  });

describe('matrice gain × effort', () => {
  beforeEach(() => resetTestIds());

  it('un gain rapide a un gain d’au moins 4 et un effort d’au plus 2', () => {
    expect(isQuickWin(4, 2)).toBe(true);
    expect(isQuickWin(5, 1)).toBe(true);
    expect(isQuickWin(3, 1)).toBe(false);
    expect(isQuickWin(4, 3)).toBe(false);
  });

  it('ordonne les points par gain décroissant, effort croissant, puis code', () => {
    const points = buildMatrix([
      opt('OPT-03', 3, 3),
      opt('OPT-02', 4, 2),
      opt('OPT-01', 4, 1),
      opt('OPT-10', 4, 1),
    ]);
    expect(points.map((p) => p.code)).toEqual(['OPT-01', 'OPT-10', 'OPT-02', 'OPT-03']);
    expect(points.filter((p) => p.quickWin).map((p) => p.code)).toEqual([
      'OPT-01',
      'OPT-10',
      'OPT-02',
    ]);
  });
});

describe('toBeIssues', () => {
  beforeEach(() => resetTestIds());

  it('sans optimisation confirmée, la soumission est bloquée', () => {
    const h = opt('OPT-01', 3, 2, { status: { value: 'hypothesis' } });
    const r = toBeIssues(buildModel([h]));
    expect(r.blockers).toEqual(['NO_OPTIMISATION']);
    expect(r.pendingCount).toBe(1);
  });

  it('un graphe sain ne bloque rien (chaîne A ← B ← C et une indépendante)', () => {
    const a = opt('OPT-01', 4, 2, { touchedElementIds: ['x'] });
    const b = opt('OPT-02', 4, 1, { dependsOn: [a.id], touchedElementIds: ['x'] });
    const c = opt('OPT-03', 3, 1, { dependsOn: [b.id], touchedElementIds: ['x'] });
    const d = opt('OPT-04', 2, 1, { touchedElementIds: ['y'] });
    const r = toBeIssues(buildModel([a, b, c, d]));
    expect(r.blockers).toEqual([]);
    expect(r.confirmedCount).toBe(4);
    const chains = dependencyChains([a, b, c, d]);
    expect(chains.get(c.id)).toEqual(['OPT-01', 'OPT-02']);
    expect(chains.get(d.id)).toEqual([]);
  });

  it('un cycle de dépendances bloque', () => {
    const a = opt('OPT-01', 3, 2);
    const b = opt('OPT-02', 3, 2, { dependsOn: [a.id] });
    const cyclic = { ...a, dependsOn: [b.id] };
    const r = toBeIssues(buildModel([cyclic, b]));
    expect(r.cycle).not.toBeNull();
    expect(r.blockers).toContain('DEPENDENCY_CYCLE');
  });

  it('un conflit non déclaré bloque, une dépendance déclarée le lève', () => {
    const a = opt('OPT-01', 3, 2, { touchedElementIds: ['x'] });
    const b = opt('OPT-02', 3, 2, { touchedElementIds: ['x'] });
    expect(toBeIssues(buildModel([a, b])).blockers).toEqual(['OPTIMISATION_CONFLICT']);
    const declared = { ...b, dependsOn: [a.id] };
    expect(toBeIssues(buildModel([a, declared])).blockers).toEqual([]);
  });

  it('une dépendance non confirmée bloque', () => {
    const a = opt('OPT-01', 3, 2, { status: { value: 'hypothesis' } });
    const b = opt('OPT-02', 3, 2, { dependsOn: [a.id] });
    const r = toBeIssues(buildModel([a, b]));
    expect(r.blockers).toEqual(['DEPENDENCY_NOT_CONFIRMED']);
    expect(r.unconfirmedDependencies).toEqual([{ optimisationId: b.id, dependencyIds: [a.id] }]);
  });
});
