import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FakeProvider,
  estimateCostEur,
  runPipelineDetailed,
  type PipelineDef,
  type PriceTable,
} from '@processia/ai';
import { checkConformity, loadReference } from '@processia/checks';
import { emptyAppModel, enumerateProcessScenarios, type BusinessModel } from '@processia/model';
import { buildPilotAppModel } from '@processia/test-fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedCheckRunner } from './checks.js';
import { planGeneration, runGeneration, type EngineDeps } from './engine.js';
import { MemoryGenerationStore } from './memory-store.js';
import { pilotCodeScenarios, pilotDocumentsCodes } from './pilot-scenario.js';
import type { AiPort } from './types.js';
import { GitWorkspace } from './workspace.js';

/**
 * Critère d'acceptation de WP-35 : l'application pilote générée (fournisseur factice, rejeu de
 * `generation/pilot-functions`) réalise les fonctions métier de P03 et P04 et passe les contrôles de
 * Processia, dont la conformité au modèle (droits, circuits, règles, exceptions) et la présence d'un
 * scénario Playwright par chemin du TO-BE. Le jeu complet des scénarios, rejoué sur l'application
 * démarrée, est décrit dans le RUNBOOK (`APPGEN_FUNCTIONS_INT`).
 */
const SKELETON = fileURLToPath(new URL('../../../templates/app-skeleton', import.meta.url));
const PRICES: PriceTable = { default: { inputPerMTokEur: 3, outputPerMTokEur: 15 } };

const workspaces: GitWorkspace[] = [];
afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.dispose();
});

function aiPort(): AiPort {
  const provider = new FakeProvider({ scenarios: pilotCodeScenarios() });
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

const model = buildPilotAppModel(
  { missionId: 'm', version: 1, elements: {} } as unknown as BusinessModel,
  {
    lenient: true,
  },
);

/**
 * Périmètre de WP-35 : le modèle antérieur porte déjà les éléments que WP-36 réalise (documents,
 * écritures, anomalies, contrôles, indicateurs, conservation), seuls ceux de WP-35 sont à générer.
 */
const wp36 = pilotDocumentsCodes(Object.values(model.elements));
const previousModel = {
  ...emptyAppModel('mission-app-test'),
  elements: Object.fromEntries(
    Object.entries(model.elements).filter(([, element]) => wp36.has(element.code)),
  ),
} as typeof model;

async function generate() {
  const workspace = await GitWorkspace.open({ branch: 'gen/v1', skeletonDir: SKELETON });
  workspaces.push(workspace);
  const store = new MemoryGenerationStore({ capEur: 50 });
  const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
  const deps: EngineDeps = {
    store,
    ai: aiPort(),
    workspace,
    checks: { run: () => simulated.check() },
    model,
    previousModel,
    persist: async () => undefined,
    staticChecks: { reference: await loadReference(SKELETON), conformityScope: 'planned' },
  };
  await planGeneration(deps, () => null);
  await runGeneration(deps);
  return { store, workspace };
}

describe('WP-35 : fonctions métier générées du pilote (P03, P04)', () => {
  it('le plan couvre les rôles, droits, circuits, règles, notifications, exceptions et écrans', async () => {
    const workspace = await GitWorkspace.open({ branch: 'gen/v1', skeletonDir: SKELETON });
    workspaces.push(workspace);
    const store = new MemoryGenerationStore({ capEur: 50 });
    const deps = {
      store,
      ai: aiPort(),
      workspace,
      checks: null,
      model,
      previousModel,
      persist: async () => undefined,
    } as EngineDeps;
    await planGeneration(deps, () => null);
    expect(store.tasks.map((t) => t.key)).toEqual(
      Array.from({ length: 12 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`),
    );
    const covered = new Set(store.tasks.flatMap((t) => t.plan?.covers ?? []));
    for (const code of [
      'ROL-01',
      'PRM-08',
      'WFL-01',
      'WFL-02',
      'RUL-01',
      'EXC-01',
      'NTF-09',
      'SCR-04',
    ]) {
      expect(covered, code).toContain(code);
    }
  });

  it('rejoue la génération : toutes les tâches faites, contrôles verts, un scénario par chemin', async () => {
    const { store, workspace } = await generate();
    expect(store.state.status).toBe('completed');
    expect(store.tasks.filter((t) => t.status === 'failed')).toEqual([]);
    const last = store.checks.at(-1)?.report;
    expect(last?.status).toBe('passed');
    expect(
      last?.steps.filter((step) => step.status === 'failed').map((step) => step.command),
    ).toEqual([]);
    expect(last?.steps.map((step) => step.command)).toContain('conformity');

    // Les scénarios du périmètre (P03, P04) : chaque chemin est porté par un test de bout en bout.
    const specs = (await workspace.snapshot()) as Map<string, string>;
    const text = [...specs]
      .filter(([path]) => /^e2e\/tests\/.+\.spec\.ts$/.test(path))
      .map(([, content]) => content)
      .join('\n');
    const inScope = new Set(['WFL-01', 'WFL-02', 'EXC-01', 'EXC-03']);
    const scenarios = enumerateProcessScenarios(model, { codes: inScope });
    expect(scenarios.map((s) => s.id)).toEqual([
      expect.stringMatching(/^cycle_dossier:/),
      expect.stringMatching(/^cycle_dossier:/),
      expect.stringMatching(/^cycle_dossier:/),
      expect.stringMatching(/^cycle_dossier:/),
      'cycle_relance:envoyer>recevoir_reponse',
      'cycle_relance:envoyer>escalader>reprendre',
      'cycle_relance:envoyer>escalader>abandonner',
      'exception:pieces_non_fournies',
      'exception:situation_imprevue',
    ]);
    for (const scenario of scenarios)
      expect(text, scenario.id).toContain(`@scenario ${scenario.id}`);

    // Contre-épreuve : sans les tests de bout en bout, la conformité réclame les neuf scénarios.
    const withoutSpecs = new Map([...specs].filter(([path]) => !path.startsWith('e2e/')));
    const missing = checkConformity(withoutSpecs, model, { codes: inScope, scenarios: true });
    expect(missing.findings.filter((f) => f.code === 'SCENARIO_MISSING')).toHaveLength(9);

    // Les droits par champ, les circuits et les règles sont dans le code, avec leur marqueur.
    for (const path of [
      'apps/api/src/access/table.ts',
      'apps/api/src/workflows/cycle-dossier.ts',
      'apps/api/src/rules/registry.ts',
      'apps/api/src/exceptions/registry.ts',
    ]) {
      expect(await workspace.exists(path), path).toBe(true);
    }
    expect(await workspace.read('apps/api/src/access/table.ts')).toContain(
      '@model app_permission:prm_08',
    );
  }, 120_000);
});

/**
 * Contre-épreuve sur l'application réelle (manuelle, exige les paquets du squelette hors ligne ; `APPGEN_INT_DATABASE_URL` ajoute les tests d'intégration) :
 * `APPGEN_FUNCTIONS_INT=1 pnpm exec vitest run packages/appgen/src/acceptance-functions.test.ts`.
 * L'arbre généré est écrit dans un dossier temporaire, installé, puis lint, typecheck et tests du
 * projet généré sont lancés. Les scénarios Playwright se jouent ensuite sur services partagés
 * (RUNBOOK, « Fonctions métier générées »).
 */
describe.skipIf(process.env['APPGEN_FUNCTIONS_INT'] !== '1')(
  'application pilote générée (réel)',
  () => {
    it('installe, passe lint, typecheck et tests', async () => {
      const { workspace } = await generate();
      const root = mkdtempSync(join(tmpdir(), 'wp35-app-'));
      try {
        for (const [path, content] of (await workspace.snapshot()) as Map<string, string>) {
          mkdirSync(dirname(join(root, path)), { recursive: true });
          writeFileSync(join(root, path), content);
        }
        const run = (...args: string[]) =>
          execFileSync('pnpm', args, { cwd: root, stdio: 'pipe', timeout: 600_000 });
        run('install', '--frozen-lockfile', '--prefer-offline');
        run('lint');
        run('typecheck');
        run('test');
        // Tests d'intégration de l'arbre généré (base dédiée, services partagés : RUNBOOK) : seulement
        // si `APPGEN_INT_DATABASE_URL` désigne une base à usage exclusif de cette exécution.
        const databaseUrl = process.env['APPGEN_INT_DATABASE_URL'];
        if (databaseUrl !== undefined && databaseUrl !== '') {
          execFileSync('pnpm', ['test:int'], {
            cwd: root,
            stdio: 'pipe',
            timeout: 600_000,
            env: {
              ...process.env,
              DATABASE_URL: databaseUrl,
              S3_ENDPOINT: process.env['APPGEN_INT_S3_ENDPOINT'] ?? 'http://localhost:9000',
              S3_ACCESS_KEY: process.env['APPGEN_INT_S3_ACCESS_KEY'] ?? 'processia',
              S3_SECRET_KEY: process.env['APPGEN_INT_S3_SECRET_KEY'] ?? 'processia-dev-secret',
              SMTP_PORT: process.env['APPGEN_INT_SMTP_PORT'] ?? '1025',
              MAILPIT_UI_PORT: process.env['APPGEN_INT_MAILPIT_UI_PORT'] ?? '8025',
            },
          });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 900_000);
  },
);
