import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FakeProvider,
  runPipelineDetailed,
  estimateCostEur,
  type PipelineDef,
  type PriceTable,
} from '@processia/ai';
import { AiBudgetExceeded } from '@processia/ai';
import { emptyAppModel, smallModel, type AppModel } from '@processia/model';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedCheckRunner } from './checks.js';
import {
  GenerationError,
  planGeneration,
  prepareDiff,
  runGeneration,
  type EngineDeps,
} from './engine.js';
import { MemoryGenerationStore } from './memory-store.js';
import { pilotCodeScenarios } from './pilot-scenario.js';
import type { AiPort, CheckReport, CheckRunner } from './types.js';
import { GitWorkspace } from './workspace.js';

const SKELETON = fileURLToPath(new URL('../../../templates/app-skeleton', import.meta.url));
void dirname;
const PRICES: PriceTable = { default: { inputPerMTokEur: 300, outputPerMTokEur: 1500 } };

const workspaces: GitWorkspace[] = [];
afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.dispose();
});

function aiPort(counter: Record<string, number>, scenarios = pilotCodeScenarios()): AiPort {
  const provider = new FakeProvider({ scenarios });
  return {
    async run<I, O>(def: PipelineDef<I, O>, input: I) {
      counter[def.name] = (counter[def.name] ?? 0) + 1;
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

async function setup(options: {
  capEur: number;
  previous?: AppModel;
  checks?: 'simulated' | CheckRunner | null;
  bundle?: Uint8Array | null;
  scenarios?: ReturnType<typeof pilotCodeScenarios>;
  store?: MemoryGenerationStore;
}) {
  const counter: Record<string, number> = {};
  const workspace = await GitWorkspace.open({
    branch: 'gen/v1',
    skeletonDir: SKELETON,
    ...(options.bundle === undefined ? {} : { bundle: options.bundle }),
  });
  workspaces.push(workspace);
  const store = options.store ?? new MemoryGenerationStore({ capEur: options.capEur });
  const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
  const checks: CheckRunner | null =
    options.checks === undefined || options.checks === 'simulated'
      ? { run: () => simulated.check() }
      : options.checks;
  const saved: { bundles: number } = { bundles: 0 };
  const deps: EngineDeps = {
    store,
    ai: aiPort(counter, options.scenarios),
    workspace,
    checks,
    model: smallModel().model,
    previousModel: options.previous ?? emptyAppModel('mission-app-test'),
    persist: async () => {
      saved.bundles += 1;
    },
  };
  return { deps, store, counter, workspace, saved };
}

describe('agent de génération', () => {
  it('entrée : refuse un modèle incohérent et une différence vide', () => {
    const { model } = smallModel();
    expect(() => prepareDiff(model, model)).toThrowError(GenerationError);
    const broken = structuredClone(model);
    const screen = Object.values(broken.elements).find((e) => e.kind === 'app_screen');
    if (screen?.kind === 'app_screen') screen.entityId = 'absent';
    expect(() => prepareDiff(emptyAppModel('mission-app-test'), broken)).toThrowError(
      /MODEL_INCOHERENT/,
    );
  });

  it('plan : une liste de tâches et l’estimation de coût', async () => {
    const { deps, store } = await setup({ capEur: 20 });
    await planGeneration(deps, () => 1.23);
    expect(store.state.status).toBe('plan_ready');
    expect(store.tasks.map((t) => t.key)).toEqual(['T01', 'T02', 'T03', 'T04']);
    expect(store.state.estimateEur).toBe(1.23);
    expect(store.state.spentEur).toBeGreaterThan(0);
  });

  it('écriture : un commit par tâche ; le défaut est corrigé par code.fix en un tour', async () => {
    const { deps, store, counter, workspace, saved } = await setup({ capEur: 20 });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    expect(counter['code.write']).toBe(4);
    expect(counter['code.fix']).toBe(1);
    expect(store.tasks.filter((t) => t.status === 'done')).toHaveLength(5);
    expect(new Set(store.tasks.map((t) => t.commit)).size).toBe(5);
    expect(store.checks.map((c) => c.report.status)).toEqual(['failed', 'passed']);
    expect(store.state.fixRounds).toEqual({ typecheck: 1 });
    expect(
      await workspace.read('apps/api/src/dossier-clients/dossier-clients.service.ts'),
    ).toContain('input.fiscalYear');
    // Un point de reprise après chaque commit.
    expect(saved.bundles).toBe(5);
    // Le squelette et les fichiers de contrôle sont intacts.
    expect(await workspace.exists('checks/MANIFEST.sha256')).toBe(true);
  });

  it('budget : arrêt propre en paused_budget, la reprise ne refait pas les tâches faites', async () => {
    const reference = await setup({ capEur: 20, checks: null });
    await planGeneration(reference.deps, () => null);
    await runGeneration(reference.deps);
    const costs = reference.store.tasks.map((t) => t.costEur);
    const planCost = reference.store.state.spentEur - costs.reduce((a, b) => a + b, 0);
    // Un peu en dessous du coût exact (les montants sont arrondis au millionième d'euro à chaque appel).
    const capAfterTwo = planCost + (costs[0] ?? 0) + (costs[1] ?? 0) - 2e-6;

    const first = await setup({ capEur: capAfterTwo, checks: null });
    await planGeneration(first.deps, () => null);
    await runGeneration(first.deps);
    expect(first.store.state.status).toBe('paused_budget');
    expect(first.store.tasks.filter((t) => t.status === 'done').map((t) => t.key)).toEqual([
      'T01',
      'T02',
    ]);
    expect(first.counter['code.write']).toBe(2);

    // Relance : nouveau plafond, mêmes tâches faites, dépôt repris au point d'arrêt.
    const bundle = await first.workspace.bundle();
    const store = new MemoryGenerationStore({ capEur: 20, spentEur: 0 });
    store.tasks = first.store.tasks.map((t) => ({ ...t }));
    store.state = { ...store.state, planSummary: 'plan', checksDue: true };
    const second = await setup({ capEur: 20, checks: null, bundle, store });
    await runGeneration(second.deps);
    expect(second.store.state.status).toBe('completed');
    expect(second.counter['code.write']).toBe(2);
    expect(second.counter['code.plan'] ?? 0).toBe(0);
    expect(second.store.tasks.map((t) => t.status)).toEqual(['done', 'done', 'done', 'done']);
    const commits = new Set(second.store.tasks.map((t) => t.commit));
    expect(commits.size).toBe(4);
  });

  it('correction bornée : trois tours puis arrêt avec rapport', async () => {
    const stuck: CheckRunner = {
      run: async (): Promise<CheckReport> => ({
        status: 'failed',
        steps: [{ command: 'lint', status: 'failed', durationMs: 1, output: 'erreur' }],
        refusals: [],
        reportKey: null,
        simulated: false,
      }),
    };
    const { deps, store, counter } = await setup({ capEur: 1000, checks: stuck });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('failed');
    expect(store.state.errorCode).toBe('CHECKS_FAILED');
    expect(counter['code.fix']).toBe(3);
    expect(store.state.fixRounds).toEqual({ lint: 3 });
    expect(store.checks).toHaveLength(4);
  });

  it('refuse une écriture dans checks/ : la tâche échoue, rien n’est commité', async () => {
    const scenarios = pilotCodeScenarios();
    scenarios['code.write'] = () => ({
      summary: 'x',
      changes: [{ op: 'write', path: 'checks/eslint.base.mjs', content: 'export default [];' }],
      missingDependencies: [],
    });
    const { deps, store, workspace } = await setup({ capEur: 20, scenarios });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('failed');
    // Refus sémantique du pipeline (une reprise puis erreur) ou refus de l'espace de travail.
    expect(['TASK_FAILED', 'CHANGES_REFUSED', 'INTERNAL']).toContain(store.state.errorCode);
    expect((await workspace.read('checks/eslint.base.mjs')) ?? '').not.toBe('export default [];');
  });
  it('plan : plafond IA atteint → code dédié BUDGET_EXCEEDED, pas INTERNAL', async () => {
    const { deps } = await setup({ capEur: 20 });
    deps.ai = {
      run: async () => {
        throw new AiBudgetExceeded(10, 10);
      },
    };
    const failure: unknown = await planGeneration(deps, () => null).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GenerationError);
    expect(failure).toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('écriture : l’échéance dépassée enregistre l’échec TIMEOUT avant toute nouvelle tâche', async () => {
    const { deps, store, counter } = await setup({ capEur: 1000, checks: null });
    await planGeneration(deps, () => null);
    deps.deadlineMs = 1000;
    deps.now = () => 2000;
    await runGeneration(deps);
    expect(store.state.status).toBe('failed');
    expect(store.state.errorCode).toBe('TIMEOUT');
    expect(counter['code.write'] ?? 0).toBe(0);
  });

  it('espace de travail : un démarrage neuf recrée la branche, une reprise la continue', async () => {
    const first = await setup({ capEur: 1000, checks: null });
    await planGeneration(first.deps, () => null);
    await runGeneration(first.deps);
    const bundle = await first.workspace.bundle();
    const done = await first.workspace.head();
    const resumed = await GitWorkspace.open({ bundle, branch: 'gen/v1', skeletonDir: SKELETON });
    workspaces.push(resumed);
    expect(await resumed.head()).toBe(done);
    const fresh = await GitWorkspace.open({
      bundle,
      branch: 'gen/v1',
      skeletonDir: SKELETON,
      fresh: true,
    });
    workspaces.push(fresh);
    expect(await fresh.head()).not.toBe(done);
    expect(await fresh.read('apps/api/src/dossier-clients/dossier-clients.service.ts')).toBeNull();
  });
});
