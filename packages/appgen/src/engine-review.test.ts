import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AiBudgetExceeded,
  FakeProvider,
  codeReviewPipeline,
  estimateCostEur,
  runPipelineDetailed,
  type FakeScenario,
  type FileChange,
  type PipelineDef,
  type PriceTable,
} from '@processia/ai';
import { loadReference, type CheckReference } from '@processia/checks';
import { emptyAppModel, smallModel } from '@processia/model';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SimulatedCheckRunner } from './checks.js';
import { correctGeneration, planGeneration, runGeneration, type EngineDeps } from './engine.js';
import { MemoryGenerationStore } from './memory-store.js';
import { pilotCodeScenarios } from './pilot-scenario.js';
import type { AiPort, CheckReport, CheckRunner, DiffFile } from './types.js';
import { GitWorkspace } from './workspace.js';

const SKELETON = fileURLToPath(new URL('../../../templates/app-skeleton', import.meta.url));
const PRICES: PriceTable = { default: { inputPerMTokEur: 300, outputPerMTokEur: 1500 } };

let reference: CheckReference;
beforeAll(async () => {
  reference = await loadReference(SKELETON);
});

const workspaces: GitWorkspace[] = [];
afterEach(async () => {
  while (workspaces.length > 0) await workspaces.pop()?.dispose();
});

const lastContent = (req: { messages: { content: string }[] }): string =>
  req.messages.at(-1)?.content ?? '';

function port(
  counter: Record<string, number>,
  requests: Record<string, string[]>,
  scenarios: Record<string, FakeScenario>,
  budgetFailure?: string,
): AiPort {
  const provider = new FakeProvider({ scenarios });
  return {
    async run<I, O>(def: PipelineDef<I, O>, input: I) {
      counter[def.name] = (counter[def.name] ?? 0) + 1;
      if (def.name === budgetFailure) throw new AiBudgetExceeded(20, 20);
      const context = { clientId: 'c', missionId: 'm' };
      const run = await runPipelineDetailed(def, input, context, { provider });
      (requests[def.name] ??= []).push(JSON.stringify(def.buildRequest(input, context)));
      return {
        output: run.output,
        costEur: estimateCostEur(run.usage, 'fake', PRICES),
        callId: null,
        model: 'fake',
      };
    },
  };
}

interface SetupOptions {
  scenarios?: Record<string, FakeScenario>;
  checks?: CheckRunner;
  budgetFailure?: string;
  store?: MemoryGenerationStore;
  bundle?: Uint8Array;
  conformityScope?: 'planned' | 'full';
}

async function setup(options: SetupOptions = {}) {
  const counter: Record<string, number> = {};
  const requests: Record<string, string[]> = {};
  const workspace = await GitWorkspace.open({
    branch: 'gen/v1',
    skeletonDir: SKELETON,
    ...(options.bundle === undefined ? {} : { bundle: options.bundle }),
  });
  workspaces.push(workspace);
  const store = options.store ?? new MemoryGenerationStore({ capEur: 500 });
  const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
  const diffs: { revision: string; files: DiffFile[] }[] = [];
  const deps: EngineDeps = {
    store,
    ai: port(
      counter,
      requests,
      { ...pilotCodeScenarios(), ...options.scenarios },
      options.budgetFailure,
    ),
    workspace,
    checks: options.checks ?? { simulated: true, run: () => simulated.check() },
    model: smallModel().model,
    previousModel: emptyAppModel('mission-app-test'),
    persist: async () => undefined,
    staticChecks: { reference, conformityScope: options.conformityScope ?? 'planned' },
    review: {
      baseBranch: null,
      persistDiff: async (revision, files) => {
        diffs.push({ revision, files });
      },
    },
  };
  return { deps, store, counter, requests, workspace, diffs };
}

const writeScenario = (extra: Record<string, FileChange[]>): FakeScenario => {
  const base = pilotCodeScenarios()['code.write'] as FakeScenario;
  return (req) => {
    const out = base(req) as { changes: FileChange[]; [k: string]: unknown };
    const task = (
      JSON.parse(/<tache>\n([\s\S]*?)\n<\/tache>/.exec(lastContent(req))?.[1] ?? '{}') as {
        key?: string;
      }
    ).key;
    return { ...out, changes: [...out.changes, ...(extra[task ?? ''] ?? [])] };
  };
};

/** Correction de test : lit le contrôle en échec et renvoie les modifications qu'on lui a préparées. */
const fixScenario = (byCheck: Record<string, FileChange[]>): FakeScenario => {
  const base = pilotCodeScenarios()['code.fix'] as FakeScenario;
  return (req) => {
    const check = (
      JSON.parse(/<controle>\n([\s\S]*?)\n<\/controle>/.exec(lastContent(req))?.[1] ?? '{}') as {
        command?: string;
      }
    ).command;
    const changes = byCheck[check ?? ''];
    if (changes !== undefined) return { summary: 'Correction.', changes, missingDependencies: [] };
    return base(req);
  };
};

const AWS_KEY = `AKIA${'ABCDEFGHIJKLMNOP'}`;

describe('contrôles de Processia dans la boucle de correction', () => {
  it('génération du pilote : tous les contrôles passent, relecture IA et différence conservée', async () => {
    const { deps, store, counter, diffs } = await setup();
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status, store.state.errorCode ?? '').toBe('completed');
    // Un seul défaut (typecheck) du pilote, corrigé en un tour ; aucun constat de Processia.
    expect(store.state.fixRounds).toEqual({ typecheck: 1 });
    const last = store.checks.at(-1)?.report;
    expect(last?.status).toBe('passed');
    expect(last?.steps.map((s) => s.category)).toEqual([
      'install',
      'typecheck',
      'lint',
      'tests',
      'build',
      'security',
      'control_files',
      'dependencies',
      'secrets',
      'access_control',
      'conformity',
    ]);
    expect(counter['code.review']).toBe(1);
    expect(store.reviews).toHaveLength(1);
    expect(store.reviews[0]?.revision).toBe(await deps.workspace.head());
    expect(store.reviews[0]?.verdict).toBe('concerns');
    expect(store.reviews[0]?.findings.map((f) => f.severity)).toEqual(['medium', 'info']);
    // La différence est celle de la génération (le squelette n'y figure pas).
    expect(diffs).toHaveLength(1);
    const paths = diffs[0]?.files.map((f) => f.path) ?? [];
    expect(paths).toContain('apps/api/src/dossier-clients/dossier-clients.controller.ts');
    expect(paths.every((p) => !p.startsWith('checks/'))).toBe(true);
    expect(diffs[0]?.files.every((f) => f.additions + f.deletions > 0)).toBe(true);
  });

  it('la relecture est indépendante : elle ne reçoit ni plan, ni tâches, ni historique', async () => {
    const { deps, requests } = await setup();
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    const request = requests['code.review']?.[0] ?? '';
    expect(request).toContain('dossier-clients.controller.ts');
    for (const forbidden of [
      'Migration de la table',
      '"T01"',
      'Écran de liste des dossiers clients',
    ]) {
      expect(request).not.toContain(forbidden);
    }
    // Un relecteur distinct : son propre pipeline (donc son propre modèle de la configuration).
    expect(codeReviewPipeline.name).toBe('code.review');
  });

  it('défaut injecté : secret détecté puis corrigé, sans citer la valeur dans le rapport', async () => {
    const { deps, store } = await setup({
      scenarios: {
        'code.write': writeScenario({
          T03: [
            {
              op: 'write',
              path: 'apps/api/src/dossier-clients/storage-config.ts',
              content: `export const accessKey = '${AWS_KEY}';\n`,
            },
          ],
        }),
        'code.fix': fixScenario({
          secrets: [{ op: 'delete', path: 'apps/api/src/dossier-clients/storage-config.ts' }],
        }),
      },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const failed = store.checks.find((c) =>
      c.report.steps.some((s) => s.command === 'secrets' && s.status === 'failed'),
    );
    expect(failed).toBeDefined();
    expect(failed?.report.steps.filter((s) => s.status === 'skipped')).toHaveLength(6);
    expect(JSON.stringify(failed?.report)).not.toContain(AWS_KEY);
    expect(store.state.fixRounds['secrets']).toBe(1);
  });

  it('défaut injecté : dépendance hors liste blanche détectée et signalée au consultant', async () => {
    const manifest = JSON.parse(await deps0Manifest()) as { dependencies: Record<string, string> };
    manifest.dependencies['left-pad'] = '1.3.0';
    const { deps, store } = await setup({
      scenarios: {
        'code.write': writeScenario({
          T03: [
            {
              op: 'write',
              path: 'apps/api/package.json',
              content: JSON.stringify(manifest, null, 2),
            },
          ],
        }),
        'code.fix': fixScenario({
          dependencies: [
            { op: 'write', path: 'apps/api/package.json', content: await deps0Manifest() },
          ],
        }),
      },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const failed = store.checks.find((c) =>
      c.report.steps.some((s) => s.command === 'dependencies' && s.status === 'failed'),
    );
    expect(failed?.report.missingDependencies).toEqual({ 'left-pad': '1.3.0' });
    // Le bac à sable n'a pas été lancé pour un projet qui ne respecte pas la liste blanche.
    expect(failed?.report.steps.find((s) => s.command === 'install')?.status).toBe('skipped');
    // Le constat est conservé structuré (code, chemin, paramètres) : la page en écrit le texte.
    expect(failed?.report.steps.find((s) => s.command === 'dependencies')?.findings).toEqual([
      {
        severity: 'high',
        code: 'DEPENDENCY_NOT_ALLOWED',
        path: 'apps/api/package.json',
        params: { name: 'left-pad', version: '1.3.0' },
      },
    ]);
  });

  it('défaut injecté : route sans politique détectée puis corrigée', async () => {
    const path = 'apps/api/src/dossier-clients/dossier-clients.controller.ts';
    const { deps, store, workspace } = await setup({
      scenarios: {
        'code.write': writeScenario({
          T03: [
            {
              op: 'replace',
              path,
              search: "  @Post()\n  @Can('dossier_client.create')\n",
              replacement: '  @Post()\n',
            },
          ],
        }),
        'code.fix': fixScenario({
          access_control: [
            {
              op: 'replace',
              path,
              search: '  @Post()\n',
              replacement: "  @Post()\n  @Can('dossier_client.create')\n",
            },
          ],
        }),
      },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const failed = store.checks.find((c) =>
      c.report.steps.some((s) => s.command === 'access_control' && s.status === 'failed'),
    );
    expect(failed?.report.steps.find((s) => s.command === 'access_control')?.output).toContain(
      'ROUTE_WITHOUT_POLICY',
    );
    expect(await workspace.read(path)).toContain("@Can('dossier_client.create')");
  });

  it('défaut injecté : élément du plan absent du code (conformité)', async () => {
    const { deps, store } = await setup({
      scenarios: {
        'code.fix': fixScenario({
          conformity: [
            {
              op: 'write',
              path: 'apps/api/src/dossier-clients/dossier-clients.service.ts',
              content: 'export {};\n',
            },
          ],
        }),
      },
      // Les marqueurs de l'écran sont retirés du code écrit : l'élément du plan manque.
    });
    // On retire le marqueur de l'écran après son écriture : la conformité le voit avant la fin.
    const writeBase = deps.ai;
    deps.ai = {
      run: async (def, input) => {
        const result = await writeBase.run(def, input);
        if (def.name === 'code.write') {
          const out = result.output as { changes: FileChange[] };
          out.changes = out.changes.map((c) =>
            c.op === 'write'
              ? { ...c, content: c.content.replace('// @model app_screen:dossiers\n', '') }
              : c,
          );
        }
        return result;
      },
    };
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    const failed = store.checks.find((c) =>
      c.report.steps.some((s) => s.command === 'conformity' && s.status === 'failed'),
    );
    expect(failed).toBeDefined();
    expect(failed?.report.steps.find((s) => s.command === 'conformity')?.output).toContain(
      'app_screen:dossiers',
    );
  });

  it('défaut injecté : test en échec et violation axe, classés par catégorie et corrigés', async () => {
    let calls = 0;
    const runner: CheckRunner = {
      run: async (): Promise<CheckReport> => {
        calls += 1;
        const failing = calls === 1;
        return {
          status: failing ? 'failed' : 'passed',
          simulated: false,
          refusals: [],
          reportKey: null,
          steps: [
            {
              command: 'test',
              status: failing ? 'failed' : 'passed',
              durationMs: 1,
              output: 'AssertionError: attendu 1, reçu 2',
            },
            {
              command: 'script',
              script: 'e2e',
              status: failing ? 'failed' : 'passed',
              durationMs: 1,
              output: failing
                ? "Violations d'accessibilité sur « dossiers » : color-contrast (serious)"
                : '',
            },
          ],
        };
      },
    };
    const { deps, store, requests } = await setup({
      checks: runner,
      scenarios: { 'code.fix': fixScenario({ test: [], e2e: [] }) },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const first = store.checks[0]?.report;
    expect(first?.status).toBe('failed');
    // Chaque contrôle du runner est classé selon la spécification 3.2.
    expect(first?.steps.slice(0, 2).map((s) => [s.command, s.category])).toEqual([
      ['test', 'tests'],
      ['script', 'accessibility'],
    ]);
    // Le premier en échec est corrigé avec sa sortie ; l'axe l'est au tour suivant.
    expect(Object.keys(store.state.fixRounds)).toEqual(['test']);
    expect(requests['code.fix']?.[0]).toContain('AssertionError');
  });
});

describe('fichiers de contrôle hors de portée de l’IA', () => {
  it('l’IA ne peut écrire ni dans checks/ ni dans la configuration des contrôles : écriture refusée, rien de commité', async () => {
    for (const path of [
      'checks/axe.ts',
      'eslint.config.mjs',
      'apps/web/tsconfig.json',
      'allowlist/dependencies.json',
      'e2e/playwright.config.ts',
    ]) {
      const { deps, store, workspace } = await setup({
        scenarios: {
          'code.write': () => ({
            summary: 'x',
            changes: [{ op: 'write', path, content: 'export {};\n' }],
            missingDependencies: [],
          }),
        },
      });
      const before = await workspace.head();
      await planGeneration(deps, () => null);
      await runGeneration(deps);
      expect(store.state.status, path).toBe('failed');
      // Refusé par le schéma de sortie (pipeline) ou par l'espace de travail : jamais écrit.
      expect(['INTERNAL', 'CHANGES_REFUSED'], path).toContain(store.state.errorCode);
      expect(await workspace.head(), path).toBe(before);
    }
  });

  it('une modification qui contournerait l’écriture (fichier de contrôle altéré dans le dépôt) refuse la génération sans correction', async () => {
    const { deps, store, workspace, counter } = await setup();
    await planGeneration(deps, () => null);
    // Altération hors des routes de l'agent : directement dans l'espace de travail.
    await appendFile(join(workspace.dir, 'checks/axe.ts'), '\n// désactivé\n');
    const ai = deps.ai;
    deps.ai = {
      run: async (def, input) => {
        const result = await ai.run(def, input);
        if (def.name === 'code.write') {
          await appendFile(join(workspace.dir, 'eslint.config.mjs'), '\nexport const off = 1;\n');
        }
        return result;
      },
    };
    await runGeneration(deps);
    expect(store.state.status).toBe('failed');
    expect(store.state.errorCode).toBe('CONTROL_FILES_MODIFIED');
    expect(counter['code.fix'] ?? 0).toBe(0);
    expect(counter['code.review'] ?? 0).toBe(0);
    const report = store.checks.at(-1)?.report;
    expect(report?.status).toBe('refused');
    expect(report?.steps.find((s) => s.command === 'control_files')?.output).toContain(
      'eslint.config.mjs',
    );
    void mkdir;
    void writeFile;
    void dirname;
  });
});

describe('relecture du consultant', () => {
  it('une demande de correction crée une correction, repasse les contrôles et relit la nouvelle révision', async () => {
    const { deps, store, counter, workspace } = await setup();
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const reviewed = store.reviews[0]?.revision;
    await correctGeneration(deps, 'Documente le contrôleur des dossiers clients.');
    expect(store.state.status, store.state.errorCode ?? '').toBe('completed');
    expect(store.tasks.at(-1)?.title).toBe('Correction demandée par le consultant');
    expect(
      await workspace.read('apps/api/src/dossier-clients/dossier-clients.controller.ts'),
    ).toContain('/** Dossiers clients');
    expect(store.reviews).toHaveLength(2);
    expect(store.reviews[1]?.revision).not.toBe(reviewed);
    expect(store.reviews[1]?.revision).toBe(await workspace.head());
    expect(counter['code.review']).toBe(2);
  });
});

/** Correction : le contrôle `consultant` reçoit la réponse donnée, les autres suivent le pilote. */
const consultantFix = (changes: FileChange[]): FakeScenario => {
  const base = pilotCodeScenarios()['code.fix'] as FakeScenario;
  return (req) => {
    const text = lastContent(req);
    if (text.includes('"command": "consultant"') || text.includes('"command":"consultant"')) {
      return { summary: 'Correction.', changes, missingDependencies: [] };
    }
    return base(req);
  };
};

describe('correction demandée par le consultant : issues sans commit', () => {
  it('une correction qui ne change rien échoue (CORRECTION_NO_CHANGE) : pas de révision, pas de relecture', async () => {
    const { deps, store, counter, workspace } = await setup({
      scenarios: { 'code.fix': consultantFix([]) },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    expect(store.state.status).toBe('completed');
    const head = await workspace.head();
    await store.patch({ correctionId: 'decision-1' });
    await correctGeneration(deps, 'Ne change rien.');
    expect(store.state.status).toBe('failed');
    expect(store.state.errorCode).toBe('CORRECTION_NO_CHANGE');
    expect(store.state.correctionId).toBeNull();
    expect(await workspace.head()).toBe(head);
    expect(store.tasks.at(-1)).toMatchObject({ kind: 'fix', status: 'failed', commit: null });
    expect(store.reviews).toHaveLength(1);
    expect(counter['code.review']).toBe(1);
  });

  it('une correction dont les modifications sont refusées par l’espace de travail échoue (CORRECTION_REFUSED)', async () => {
    const { deps, store, workspace } = await setup({
      scenarios: {
        'code.fix': consultantFix([{ op: 'delete', path: 'apps/api/src/inexistant.ts' }]),
      },
    });
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    const head = await workspace.head();
    await correctGeneration(deps, 'Supprime un fichier qui n’existe pas.');
    expect(store.state.status).toBe('failed');
    expect(store.state.errorCode).toBe('CORRECTION_REFUSED');
    expect(await workspace.head()).toBe(head);
    expect(store.tasks.at(-1)).toMatchObject({ kind: 'fix', status: 'failed', commit: null });
  });

  it('la correction en pause (plafond) est rejouée à la reprise : elle n’est pas perdue', async () => {
    const first = await setup();
    await planGeneration(first.deps, () => null);
    await runGeneration(first.deps);
    expect(first.store.state.status).toBe('completed');
    await first.store.patch({ correctionId: 'decision-1' });
    const before = await first.workspace.head();
    // Le plafond est atteint dès l'appel de la correction.
    const broke: EngineDeps = {
      ...first.deps,
      ai: {
        run: async (def) => {
          if (def.name === 'code.fix') throw new AiBudgetExceeded(20, 20);
          throw new Error('inattendu');
        },
      },
    };
    await correctGeneration(broke, 'Documente le contrôleur des dossiers clients.');
    expect(first.store.state.status).toBe('paused_budget');
    expect(first.store.state.correctionId).toBe('decision-1');
    expect(await first.workspace.head()).toBe(before);
    // Reprise : la phase `correct` rejoue la demande avec la même décision.
    await first.store.patch({ status: 'fixing' });
    await correctGeneration(first.deps, 'Documente le contrôleur des dossiers clients.');
    expect(first.store.state.status, first.store.state.errorCode ?? '').toBe('completed');
    expect(first.store.state.correctionId).toBeNull();
    expect(await first.workspace.head()).not.toBe(before);
    expect(first.store.reviews).toHaveLength(2);
  });

  it('les tours de contrôle continuent la numérotation : aucun doublon avec ceux d’origine', async () => {
    const { deps, store } = await setup();
    await planGeneration(deps, () => null);
    await runGeneration(deps);
    await correctGeneration(deps, 'Documente le contrôleur des dossiers clients.');
    const rounds = store.checks.map((c) => c.round);
    expect(rounds.length).toBeGreaterThan(1);
    expect(rounds).toEqual(rounds.map((_, i) => i + 1));
  });
});

describe('plafond atteint pendant la relecture', () => {
  it('pause, puis la reprise ne refait que la relecture', async () => {
    const first = await setup({ budgetFailure: 'code.review' });
    await planGeneration(first.deps, () => null);
    await runGeneration(first.deps);
    expect(first.store.state.status).toBe('paused_budget');
    expect(first.store.reviews).toHaveLength(0);
    const bundle = await first.workspace.bundle();
    const store = new MemoryGenerationStore({ capEur: 20, spentEur: 0 });
    store.tasks = first.store.tasks.map((t) => ({ ...t }));
    store.state = { ...store.state, planSummary: 'plan', checksDue: false };
    const second = await setup({ store, bundle });
    await runGeneration(second.deps);
    expect(second.store.state.status).toBe('completed');
    expect(second.counter['code.write'] ?? 0).toBe(0);
    expect(second.counter['code.review']).toBe(1);
    expect(second.store.reviews).toHaveLength(1);
  });
});

async function deps0Manifest(): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile(join(SKELETON, 'apps/api/package.json'), 'utf8');
}
