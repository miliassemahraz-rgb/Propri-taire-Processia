import { describe, expect, it } from 'vitest';
import {
  buildRecetteScenarios,
  buildTestdataInput,
  normalizeTestdata,
  RecetteScenarioDefSchema,
  recetteAccounts,
} from './recette.js';
import { enumerateProcessScenarios } from './ops/scenarios.js';
import { smallModel } from './testing/small-model.js';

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
