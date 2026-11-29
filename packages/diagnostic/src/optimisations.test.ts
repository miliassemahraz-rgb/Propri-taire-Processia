import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyChangeSet,
  buildActivity,
  buildFinding,
  buildModel,
  resetTestIds,
  type BusinessModel,
  type Finding,
} from '@processia/model';
import { buildEffort, computeGain } from './gains.js';
import { buildOptimisationsChangeSet, type OptimisationCandidate } from './optimisations.js';

const AT = '2026-11-28T10:00:00.000Z';

let finding: Finding;
let model: BusinessModel;

beforeEach(() => {
  resetTestIds();
  const macro = buildActivity({ level: 'macro' });
  const proc = buildActivity({ level: 'process', parentId: macro.id });
  const task = buildActivity({ level: 'task', parentId: proc.id });
  finding = buildFinding({ location: [task.id], status: { value: 'confirmed' } });
  model = buildModel([macro, proc, task, finding]);
});

const candidate = (over: Partial<OptimisationCandidate> = {}): OptimisationCandidate => ({
  key: 'A',
  label: 'Relance automatique',
  findingIds: [finding.id],
  changeSet: { baseVersion: model.version, ops: [], cause: 'optimisation', summary: 'Relance' },
  touchedElementIds: [],
  dependsOnIds: [],
  dependsOnKeys: [],
  gain: computeGain({
    volume: { low: 240, high: 480, origin: 'standard_ratio' },
    duration: { low: 8, high: 15, origin: 'standard_ratio' },
    share: { low: 0.5, high: 0.8, origin: 'standard_ratio' },
    hourlyCost: { low: 45, high: 45, origin: 'standard_ratio' },
  }),
  effort: buildEffort(['engine_configuration'], ['reminder'], 'Configuration du moteur'),
  rationale: 'Les relances manuelles sont répétitives.',
  ...over,
});

const build = (candidates: OptimisationCandidate[], m: BusinessModel = model) =>
  buildOptimisationsChangeSet({ model: m, candidates, at: AT, summary: 'Optimisations' });

describe('buildOptimisationsChangeSet', () => {
  it('écrit des optimisations en hypothèse, origine ai_knowledge, avec dépendances entre candidats', () => {
    const built = build([
      candidate(),
      candidate({ key: 'B', label: 'Escalade', dependsOnKeys: ['A'] }),
    ]);
    expect(built.created).toBe(2);
    const applied = applyChangeSet(model, built.changeSet!, { at: AT, actor: 'ai' });
    expect(applied.ok, JSON.stringify(applied)).toBe(true);
    if (!applied.ok) return;
    const opts = Object.values(applied.model.elements).filter((e) => e.kind === 'optimisation');
    expect(opts).toHaveLength(2);
    for (const o of opts) {
      expect(o.status.value).toBe('hypothesis');
      expect(o.provenance.origin).toBe('ai_knowledge');
      expect(o.provenance.author.type).toBe('ai');
      expect(o.code).toMatch(/^OPT/);
    }
    const a = opts.find((o) => o.label === 'Relance automatique');
    const b = opts.find((o) => o.label === 'Escalade');
    expect(b?.kind === 'optimisation' && b.dependsOn).toEqual([a?.id]);
  });

  it('ne reproduit pas une optimisation déjà dans le modèle', () => {
    const first = build([candidate()]);
    const applied = applyChangeSet(model, first.changeSet!, { at: AT, actor: 'ai' });
    if (!applied.ok) throw new Error('application impossible');
    const again = build([candidate()], applied.model);
    expect(again.changeSet).toBeNull();
    expect(again.duplicates).toBe(1);
  });

  it('ignore un candidat dont le constat n’existe pas', () => {
    const built = build([candidate({ findingIds: ['absent'] })]);
    expect(built.changeSet).toBeNull();
    expect(built.unlocated).toBe(1);
  });

  it('une dépendance vers une optimisation existante est conservée', () => {
    const first = build([candidate()]);
    const applied = applyChangeSet(model, first.changeSet!, { at: AT, actor: 'ai' });
    if (!applied.ok) throw new Error('application impossible');
    const existing = Object.values(applied.model.elements).find((e) => e.kind === 'optimisation');
    const second = build(
      [candidate({ key: 'C', label: 'Suivi', dependsOnIds: [existing!.id] })],
      applied.model,
    );
    const again = applyChangeSet(applied.model, second.changeSet!, { at: AT, actor: 'ai' });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    const c = Object.values(again.model.elements).find(
      (e) => e.kind === 'optimisation' && e.label === 'Suivi',
    );
    expect(c?.kind === 'optimisation' && c.dependsOn).toEqual([existing!.id]);
  });
});
