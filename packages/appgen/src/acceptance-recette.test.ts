import { fileURLToPath } from 'node:url';
import {
  FakeProvider,
  estimateCostEur,
  runPipelineDetailed,
  testdataPipeline,
  type FakeScenario,
  type PipelineDef,
  type PriceTable,
} from '@processia/ai';
import { loadReference } from '@processia/checks';
import {
  RecetteScenarioDefSchema,
  buildRecetteScenarios,
  buildTestdataInput,
  emptyAppModel,
  enumerateProcessScenarios,
  normalizeTestdata,
  recetteAccounts,
  type BusinessModel,
} from '@processia/model';
import { PILOT_RECETTE_SCENARIOS, buildPilotAppModel } from '@processia/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedCheckRunner } from './checks.js';
import { planGeneration, runGeneration, type EngineDeps } from './engine.js';
import { MemoryGenerationStore } from './memory-store.js';
import { pilotCodeScenarios } from './pilot-scenario.js';
import type { AiPort } from './types.js';
import { GitWorkspace } from './workspace.js';

/**
 * Critère d'acceptation de WP-37 côté générateur : la recette de l'application pilote se déduit du
 * modèle. Chaque chemin et chaque exception du TO-BE donne un scénario de recette lisible dont
 * l'identifiant est celui du test Playwright généré (le même scénario sert aux deux), les jeux de
 * données fictifs couvrent tous les objets du modèle et un compte de test existe par rôle. Le
 * déroulement dans le navigateur (échec, correction, nouvelle version, clôture) est prouvé par
 * `e2e/tests/z-recette.spec.ts` et `apps/api/src/recette/recette.int.test.ts`.
 */
const SKELETON = fileURLToPath(new URL('../../../templates/app-skeleton', import.meta.url));
const PRICES: PriceTable = { default: { inputPerMTokEur: 3, outputPerMTokEur: 15 } };

const workspaces: GitWorkspace[] = [];
afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.dispose();
});

const model = buildPilotAppModel(
  { missionId: 'm', version: 1, elements: {} } as unknown as BusinessModel,
  { lenient: true },
);

function aiPort(scenarios: Record<string, FakeScenario>): AiPort {
  const provider = new FakeProvider({ scenarios });
  return {
    async run<I, O>(def: PipelineDef<I, O>, input: I) {
      const run = await runPipelineDetailed(
        def,
        input,
        { clientId: 'c', missionId: 'm' },
        { provider },
      );
      return {
        output: run.output,
        costEur: estimateCostEur(run.usage, 'fake', PRICES),
        callId: null,
        model: 'fake',
      };
    },
  };
}

describe('WP-37 : la recette du pilote se déduit du modèle', () => {
  it('un scénario de recette lisible par chemin et par exception, identique au scénario Playwright généré', async () => {
    const workspace = await GitWorkspace.open({ branch: 'gen/v1', skeletonDir: SKELETON });
    workspaces.push(workspace);
    const store = new MemoryGenerationStore({ capEur: 50 });
    const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
    const engine = {
      store,
      ai: aiPort(pilotCodeScenarios()),
      workspace,
      checks: { run: () => simulated.check() },
      model,
      previousModel: emptyAppModel('mission-app-test'),
      persist: async () => undefined,
      staticChecks: { reference: await loadReference(SKELETON), conformityScope: 'planned' },
    } as EngineDeps;
    await planGeneration(engine, () => null);
    await runGeneration(engine);
    expect(store.state.status).toBe('completed');

    const files = (await workspace.snapshot()) as Map<string, string>;
    const specs = [...files]
      .filter(([path]) => /^e2e\/tests\/.+\.spec\.ts$/.test(path))
      .map(([, content]) => content)
      .join('\n');

    const scenarios = buildRecetteScenarios(model);
    expect(scenarios.map((s) => s.scenarioId)).toEqual(
      enumerateProcessScenarios(model).map((s) => s.id),
    );
    expect(scenarios.length).toBeGreaterThanOrEqual(12);
    expect(scenarios.some((s) => s.kind === 'exception')).toBe(true);
    for (const scenario of scenarios) {
      RecetteScenarioDefSchema.parse(scenario);
      expect(specs, scenario.scenarioId).toContain(`@scenario ${scenario.scenarioId}`);
      // Début, fin et au moins une étape jouée par un rôle du modèle.
      expect(scenario.steps.length, scenario.scenarioId).toBeGreaterThanOrEqual(2);
      expect(scenario.workflowLabel).not.toBe('');
    }
  }, 180_000);

  it('les jeux de données fictifs couvrent chaque objet, sans donnée réelle, et un compte par rôle', async () => {
    const input = buildTestdataInput(model, 'Pilote');
    expect(input.entities.length).toBeGreaterThan(5);
    const run = await runPipelineDetailed(
      testdataPipeline,
      input,
      { clientId: 'c', missionId: 'm' },
      {
        provider: new FakeProvider({
          scenarios: PILOT_RECETTE_SCENARIOS as Record<string, FakeScenario>,
        }),
      },
    );
    const datasets = normalizeTestdata(run.output, input);
    expect(datasets.map((d) => d.entityKey)).toEqual(input.entities.map((e) => e.key));
    for (const entity of input.entities) {
      const dataset = datasets.find((d) => d.entityKey === entity.key);
      expect(dataset?.records, entity.key).toHaveLength(input.recordsPerEntity);
      // Le premier enregistrement renseigne tous les champs obligatoires.
      const first = dataset?.records[0];
      for (const field of entity.fields.filter((f) => f.required)) {
        expect(first?.values[field.key], `${entity.key}.${field.key}`).toBeDefined();
      }
    }
    // Aucune adresse de courriel hors du domaine réservé aux essais.
    const text = JSON.stringify(datasets);
    expect(
      text.match(/[\w.+-]+@[\w.-]+\.\w+/g)?.filter((m) => !m.endsWith('@exemple.test')),
    ).toEqual([]);
    const accounts = recetteAccounts(model);
    expect(accounts.length).toBe(
      Object.values(model.elements).filter((e) => e.kind === 'app_role').length,
    );
    expect(new Set(accounts.map((a) => a.email)).size).toBe(accounts.length);
  });
});
