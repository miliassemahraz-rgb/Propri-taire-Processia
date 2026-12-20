import { describe, expect, it } from 'vitest';
import {
  buildRecetteScenarios,
  buildRecetteScenariosReport,
  TestdataContentSchema,
  buildTestdataInput,
  normalizeTestdata,
  RecetteScenarioDefSchema,
  recetteAccounts,
} from './recette.js';
import { enumerateProcessScenarios } from './ops/scenarios.js';
import { smallModel } from './testing/small-model.js';
import { appTestId, buildAppException } from './testing/factories.js';
import type { AppModel } from './schema/app-model.js';
import type { AppWorkflow } from './schema/elements.js';

describe('buildRecetteScenarios', () => {
  const { model } = smallModel();

  it('produit un scénario par chemin et par exception, avec l’identifiant du marqueur @scenario', () => {
    const scenarios = buildRecetteScenarios(model);
    const wanted = enumerateProcessScenarios(model).map((s) => s.id);
    expect(scenarios.map((s) => s.scenarioId)).toEqual(wanted);
    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) RecetteScenarioDefSchema.parse(scenario);
  });

  it('écrit les étapes dans l’ordre : début, transitions, fin', () => {
    const path = buildRecetteScenarios(model).find((s) => s.kind === 'path');
    expect(path).toBeDefined();
    const kinds = path?.steps.map((s) => s.kind) ?? [];
    expect(kinds[0]).toBe('start');
    expect(kinds.at(-1)).toBe('end');
    expect(kinds.slice(1, -1).every((k) => k === 'transition')).toBe(true);
  });

  it('est déterministe', () => {
    expect(buildRecetteScenarios(model)).toEqual(buildRecetteScenarios(model));
  });
});

describe('recetteAccounts', () => {
  it('donne un compte fictif par rôle, sur un domaine réservé aux essais', () => {
    const { model } = smallModel();
    const accounts = recetteAccounts(model);
    expect(accounts.length).toBeGreaterThan(0);
    for (const account of accounts) expect(account.email).toMatch(/@recette\.example\.test$/);
    expect(new Set(accounts.map((a) => a.email)).size).toBe(accounts.length);
  });
});

describe('données fictives', () => {
  const { model } = smallModel();
  const input = buildTestdataInput(model, 'Application');

  it('décrit les objets sans donnée', () => {
    expect(input.entities.length).toBeGreaterThan(0);
    expect(JSON.stringify(input)).not.toContain('values');
  });

  it('normalise : champs inconnus retirés, objet omis remplacé par un jeu minimal', () => {
    const first = input.entities[0];
    expect(first).toBeDefined();
    const datasets = normalizeTestdata(
      {
        datasets: [
          {
            entityKey: first?.key ?? '',
            records: [
              { label: 'a', values: { inconnu: 'x', [first?.fields[0]?.key ?? '']: 'ok' } },
            ],
          },
        ],
      },
      input,
    );
    expect(datasets).toHaveLength(input.entities.length);
    expect(datasets[0]?.records[0]?.values).not.toHaveProperty('inconnu');
    for (const dataset of datasets) expect(dataset.records.length).toBeGreaterThan(0);
  });
});

describe('buildRecetteScenarios : définitions valides à la construction', () => {
  const base = smallModel();

  const withException = (over: { workflowId: string; label?: string }): AppModel => {
    const exception = buildAppException({
      id: appTestId(),
      key: 'sans_circuit',
      label: over.label ?? 'Exception',
      workflowId: over.workflowId,
      trigger: { kind: 'manual' },
      circuit: [{ label: 'Prévenir', roleId: base.ids['role'] as string, action: 'notify' }],
      fromIds: [],
    });
    const model = structuredClone(base.model);
    model.elements[exception.id] = exception;
    return model;
  };

  it('donne un objet de repli à une exception dont le circuit est inconnu', () => {
    const model = withException({ workflowId: appTestId() });
    const { scenarios, rejected } = buildRecetteScenariosReport(model);
    const orphan = scenarios.find((s) => s.scenarioId === 'exception:sans_circuit');
    expect(rejected).toEqual([]);
    expect(orphan?.entityLabel.length).toBeGreaterThan(0);
    for (const scenario of scenarios) RecetteScenarioDefSchema.parse(scenario);
  });

  it('coupe les libellés trop longs aux limites du schéma de lecture', () => {
    const model = withException({ workflowId: appTestId(), label: 'x'.repeat(400) });
    const workflow = Object.values(model.elements).find(
      (e): e is AppWorkflow => e.kind === 'app_workflow',
    ) as AppWorkflow;
    workflow.label = 'y'.repeat(450);
    const { scenarios } = buildRecetteScenariosReport(model);
    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      expect(scenario.workflowLabel.length).toBeLessThanOrEqual(300);
      RecetteScenarioDefSchema.parse(scenario);
    }
  });

  it('écarte et signale une définition irrécupérable au lieu de la stocker', () => {
    const model = structuredClone(base.model);
    const workflow = Object.values(model.elements).find(
      (e): e is AppWorkflow => e.kind === 'app_workflow',
    ) as AppWorkflow;
    workflow.key = 'z'.repeat(320);
    const { scenarios, rejected } = buildRecetteScenariosReport(model);
    expect(rejected.length).toBeGreaterThan(0);
    for (const scenario of scenarios) RecetteScenarioDefSchema.parse(scenario);
  });
});

describe('modèle sans objet', () => {
  it('ne décrit aucun objet : le pipeline testdata n’a rien à produire', () => {
    const model = structuredClone(smallModel().model);
    for (const [id, element] of Object.entries(model.elements)) {
      if (element.kind === 'app_entity') delete model.elements[id];
    }
    const input = buildTestdataInput(model, 'Application');
    expect(input.entities).toEqual([]);
    expect(normalizeTestdata(undefined, input)).toEqual([]);
    expect(TestdataContentSchema.safeParse({ datasets: [] }).success).toBe(false);
  });
});
