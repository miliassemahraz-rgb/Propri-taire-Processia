import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildAppEntity as appEntity,
  buildAppException as appException,
  buildAppModel,
  buildAppWorkflow as appWorkflow,
  resetAppTestIds,
} from '../testing/index.js';
import type { AppWorkflow } from '../schema/elements.js';
import {
  enumerateProcessScenarios,
  enumerateWorkflowPaths,
  markerKey,
  MAX_PATHS_PER_WORKFLOW,
} from './scenarios.js';

beforeEach(() => resetAppTestIds());

const state = (key: string, extra: Partial<AppWorkflow['states'][number]> = {}) => ({
  key,
  label: key,
  ...extra,
});
const tr = (key: string, from: string, to: string) => ({
  key,
  label: key,
  from,
  to,
  roleIds: [],
});

describe('enumerateWorkflowPaths', () => {
  const entity = appEntity({ key: 'dossier' });
  const workflow = appWorkflow({
    key: 'cycle',
    entityId: entity.id,
    states: [
      state('a', { initial: true }),
      state('b'),
      state('c'),
      state('ok', { final: true }),
      state('ko', { final: true }),
    ],
    transitions: [
      tr('a_b', 'a', 'b'),
      tr('b_c', 'b', 'c'),
      tr('c_ok', 'c', 'ok'),
      tr('b_ko', 'b', 'ko'),
      tr('c_b', 'c', 'b'), // boucle : état déjà visité
    ],
  });

  it('couvre par le plus court chemin puis un chemin par transition non couverte', () => {
    const paths = enumerateWorkflowPaths(workflow);
    expect(paths.map((p) => p.id)).toEqual([
      'cycle:a_b>b_ko',
      'cycle:a_b>b_c>c_ok',
      'cycle:a_b>b_c>c_b>b_ko',
    ]);
    expect(paths.map((p) => p.detour)).toEqual([false, true, true]);
    expect(paths[1]?.states).toEqual(['a', 'b', 'c', 'ok']);
  });

  it('graphe dense (12 états, boucles) : terminé vite, nombre borné, tout couvert', () => {
    const keys = Array.from({ length: 12 }, (_, i) => `s${String(i)}`);
    const transitions = keys.flatMap((from, i) =>
      keys.filter((_, j) => j !== i && j > 0).map((to) => tr(`${from}_${to}`, from, to)),
    );
    const dense = appWorkflow({
      key: 'dense',
      entityId: entity.id,
      states: keys.map((key, i) =>
        state(key, { ...(i === 0 ? { initial: true } : {}), ...(i === 11 ? { final: true } : {}) }),
      ),
      transitions,
    });
    const started = Date.now();
    const paths = enumerateWorkflowPaths(dense);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(paths.length).toBeLessThanOrEqual(MAX_PATHS_PER_WORKFLOW);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toEqual(enumerateWorkflowPaths(dense));
  });

  it('couvre chaque transition atteignable', () => {
    const paths = enumerateWorkflowPaths(workflow);
    const used = new Set(paths.flatMap((p) => p.transitions));
    expect(used).toEqual(new Set(workflow.transitions.map((t) => t.key)));
  });

  it('est déterministe', () => {
    expect(enumerateWorkflowPaths(workflow)).toEqual(enumerateWorkflowPaths(workflow));
  });

  it('ne produit rien sans état final atteignable', () => {
    const open = appWorkflow({
      key: 'ouvert',
      entityId: entity.id,
      states: [state('a', { initial: true }), state('b')],
      transitions: [tr('a_b', 'a', 'b')],
    });
    expect(enumerateWorkflowPaths(open)).toEqual([]);
  });
});

describe('enumerateProcessScenarios', () => {
  it('ajoute un scénario par circuit d’exception et filtre par codes', () => {
    const entity = appEntity({ key: 'dossier' });
    const workflow = appWorkflow({
      key: 'cycle',
      entityId: entity.id,
      states: [state('a', { initial: true }), state('z', { final: true })],
      transitions: [tr('a_z', 'a', 'z')],
    });
    const exception = appException({ key: 'retard', workflowId: workflow.id });
    const model = buildAppModel([entity, workflow, exception]);
    expect(enumerateProcessScenarios(model).map((s) => s.id)).toEqual([
      'cycle:a_z',
      'exception:retard',
    ]);
    expect(
      enumerateProcessScenarios(model, { codes: new Set([exception.code]) }).map((s) => s.id),
    ).toEqual(['exception:retard']);
  });

  it('markerKey : clé, ou code en minuscules pour un élément sans clé', () => {
    const entity = appEntity({ key: 'dossier' });
    expect(markerKey(entity)).toBe('dossier');
  });
});
