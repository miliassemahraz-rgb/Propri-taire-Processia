import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildAppEntity as appEntity,
  buildAppException as appException,
  buildAppModel,
  buildAppWorkflow as appWorkflow,
  resetAppTestIds,
} from '../testing/index.js';
import type { AppWorkflow } from '../schema/elements.js';
import { enumerateProcessScenarios, enumerateWorkflowPaths, markerKey } from './scenarios.js';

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

  it('énumère les chemins simples puis un détour par transition de reprise', () => {
    const paths = enumerateWorkflowPaths(workflow);
    expect(paths.map((p) => p.id)).toEqual([
      'cycle:a_b>b_c>c_ok',
      'cycle:a_b>b_ko',
      'cycle:a_b>b_c>c_b>b_ko',
    ]);
    expect(paths.map((p) => p.detour)).toEqual([false, false, true]);
    expect(paths[0]?.states).toEqual(['a', 'b', 'c', 'ok']);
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
