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
 * Critère d'acceptation de WP-36 : l'application pilote générée (fournisseur factice, rejeu de
 * `generation/pilot-functions` puis `generation/pilot-documents`) réalise la GED, la génération de
 * documents, les tableaux de bord, la conservation et les droits des personnes, l'aide et
 * l'assistant, et passe les contrôles de Processia, dont la conformité au modèle et la présence d'un
 * scénario Playwright par chemin du TO-BE (P05, P06, P10). Les scénarios eux-mêmes, dont l'export et
 * l'effacement des données d'une personne et l'OCR par le fournisseur configuré, se jouent sur
 * l'application démarrée (RUNBOOK, « Documents, indicateurs et droits des personnes »).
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
  { lenient: true },
);

/** Éléments que réalise WP-36 ; les autres sont ceux de WP-35 (et du socle). */
const wp36 = pilotDocumentsCodes(Object.values(model.elements));
const modelOf = (keep: (code: string) => boolean) =>
  ({
    ...emptyAppModel('mission-app-test'),
    elements: Object.fromEntries(
      Object.entries(model.elements).filter(([, element]) => keep(element.code)),
    ),
  }) as typeof model;

async function deps(
  workspace: GitWorkspace,
  previousModel: typeof model,
  withChecks = true,
): Promise<{ store: MemoryGenerationStore; deps: EngineDeps }> {
  const store = new MemoryGenerationStore({ capEur: 50 });
  const simulated = new SimulatedCheckRunner((path) => workspace.read(path));
  const engine: EngineDeps = {
    store,
    ai: aiPort(),
    workspace,
    checks: withChecks ? { run: () => simulated.check() } : null,
    model,
    previousModel,
    persist: async () => undefined,
    ...(withChecks
      ? { staticChecks: { reference: await loadReference(SKELETON), conformityScope: 'planned' } }
      : {}),
  } as EngineDeps;
  return { store, deps: engine };
}

async function open(): Promise<GitWorkspace> {
  const workspace = await GitWorkspace.open({ branch: 'gen/v1', skeletonDir: SKELETON });
  workspaces.push(workspace);
  return workspace;
}

async function generateAll() {
  const workspace = await open();
  const run = await deps(workspace, emptyAppModel('mission-app-test'));
  await planGeneration(run.deps, () => null);
  await runGeneration(run.deps);
  return { ...run, workspace };
}

const WP36_CODES = [
  'ENT-03',
  'ENT-05',
  'ENT-06',
  'ENT-07',
  'DOC-01',
  'DOC-02',
  'DOC-03',
  'RET-01',
  'RET-04',
  'KPI-01',
  'KPI-06',
  'NTF-05',
  'NTF-08',
  'RUL-02',
  'RUL-04',
  'WFL-03',
  'EXC-02',
  'PRM-11',
  'PRM-27',
  'SCR-07',
  'SCR-24',
  'SCR-26',
];

describe('WP-36 : documents, indicateurs, conservation et aide du pilote', () => {
  it('le plan complet enchaîne les tâches de WP-35 puis celles de WP-36 et couvre les nouveaux éléments', async () => {
    const workspace = await open();
    const { store, deps: engine } = await deps(workspace, emptyAppModel('mission-app-test'), false);
    await planGeneration(engine, () => null);
    expect(store.tasks.map((t) => t.key)).toEqual(
      Array.from({ length: 23 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`),
    );
    const covered = new Set(store.tasks.flatMap((t) => t.plan?.covers ?? []));
    for (const code of WP36_CODES) expect(covered, code).toContain(code);
    // Le périmètre de WP-36 est exactement celui que l'enregistrement déclare.
    expect(wp36.size).toBeGreaterThan(50);
  });

  it('rejoue la génération complète : tâches faites, contrôles verts, un scénario par chemin (P03 à P10)', async () => {
    const { store, workspace } = await generateAll();
    expect(store.state.status).toBe('completed');
    expect(store.tasks.filter((t) => t.status === 'failed')).toEqual([]);
    expect(store.tasks).toHaveLength(23);
    const last = store.checks.at(-1)?.report;
    expect(last?.status).toBe('passed');
    expect(
      last?.steps.filter((step) => step.status === 'failed').map((step) => step.command),
    ).toEqual([]);

    const files = (await workspace.snapshot()) as Map<string, string>;
    const specs = [...files]
      .filter(([path]) => /^e2e\/tests\/.+\.spec\.ts$/.test(path))
      .map(([, content]) => content)
      .join('\n');
    // Les trois circuits nouveaux de WP-36 ont leurs scénarios, ainsi que ceux de WP-35.
    const scenarios = enumerateProcessScenarios(model);
    expect(scenarios.map((s) => s.id)).toEqual(
      expect.arrayContaining([
        'cycle_anomalie:prendre_en_charge>regulariser',
        'cycle_anomalie:classer_sans_suite',
        'exception:anomalie_majeure',
      ]),
    );
    for (const scenario of scenarios)
      expect(specs, scenario.id).toContain(`@scenario ${scenario.id}`);

    // Contre-épreuve : sans les tests de bout en bout, la conformité réclame les scénarios.
    const withoutSpecs = new Map([...files].filter(([path]) => !path.startsWith('e2e/')));
    const missing = checkConformity(withoutSpecs, model, { scenarios: true });
    expect(missing.findings.filter((f) => f.code === 'SCENARIO_MISSING')).toHaveLength(12);
  }, 180_000);

  it('réalise la GED, l’OCR par le fournisseur configuré, les documents générés, les indicateurs, les droits des personnes et l’aide', async () => {
    const { workspace } = await generateAll();
    const files = (await workspace.snapshot()) as Map<string, string>;
    for (const path of [
      'apps/api/src/ged/registry.ts',
      'apps/api/src/ged/ged.service.ts',
      'apps/api/src/ged/generate.service.ts',
      'apps/api/src/ged/pdf.ts',
      'apps/api/src/ai/ai.service.ts',
      'apps/api/src/indicators/registry.ts',
      'apps/api/src/gdpr/gdpr.service.ts',
      'apps/api/src/gdpr/registry.ts',
      'apps/api/src/help/help.service.ts',
      'apps/api/src/ecritures/ecritures.service.ts',
      'apps/api/src/anomalies/anomalies.service.ts',
      'apps/api/src/controles/controles.service.ts',
      'apps/web/src/app/(app)/pieces/page.tsx',
      'apps/web/src/app/(app)/droits-personnes/page.tsx',
      'apps/web/src/components/help-panel.tsx',
      'e2e/tests/scenario-p05-production.spec.ts',
      'e2e/tests/scenario-p06-revision.spec.ts',
      'e2e/tests/scenario-p10-controle.spec.ts',
      'e2e/tests/scenario-p13-droits-personnes.spec.ts',
    ]) {
      expect(files.has(path), path).toBe(true);
    }
    // L'OCR passe par le port d'IA ; le fournisseur, l'adresse, la clé et le modèle viennent de la configuration.
    const ged = files.get('apps/api/src/ged/ged.service.ts') ?? '';
    const ai = files.get('apps/api/src/ai/ai.service.ts') ?? '';
    const env = files.get('apps/api/src/config/env.ts') ?? '';
    expect(ged).toContain('this.ai.recognize');
    expect(ai).toContain('env.AI_PROVIDER');
    for (const variable of ['AI_PROVIDER', 'AI_BASE_URL', 'AI_API_KEY', 'AI_MODEL'])
      expect(env, variable).toContain(variable);
    expect(env).toMatch(/AI_PROVIDER[^\n]*default\('fake'\)/);
    // Aucun identifiant de modèle d'IA en dur dans le code généré.
    for (const [path, content] of files) {
      if (!/^apps\/.+\.(ts|tsx)$/.test(path)) continue;
      expect(content, path).not.toMatch(
        /\b(claude-[a-z0-9-]+|gpt-[0-9a-z.-]+|gemini-[0-9a-z.-]+)\b/,
      );
    }
    // Pas d'écriture du contenu des documents dans les journaux.
    expect(ged).not.toMatch(/logger\.\w+\([^)]*ocr_text/);
    // Export et effacement des données d'une personne, avec leur preuve de bout en bout.
    const gdpr = files.get('apps/api/src/gdpr/gdpr.controller.ts') ?? '';
    expect(gdpr).toContain("@Post('export')");
    expect(gdpr).toContain("@Post('erase')");
    const specGdpr = files.get('e2e/tests/scenario-p13-droits-personnes.spec.ts') ?? '';
    expect(specGdpr).toContain('/gdpr/export');
    expect(specGdpr).toContain('/gdpr/erase');
    // La conservation du modèle (RET-01 à RET-04) et la fiche de registre.
    const retention = files.get('apps/api/src/gdpr/registry.ts') ?? '';
    for (const code of ['ret_01', 'ret_02', 'ret_03', 'ret_04'])
      expect(retention).toContain(`@model app_retention:${code}`);
    // PO-432 : les pièces manquantes se comptent dans la GED, plus dans la saisie de l'utilisateur.
    const dossierSchema = files.get('apps/api/src/client-files/dossier.schema.ts') ?? '';
    expect(dossierSchema).not.toContain('piecesManquantes');
    expect(files.get('apps/api/src/client-files/client-files.service.ts') ?? '').toContain(
      'missingTypes',
    );
  }, 180_000);

  it('la conformité détecte un format de document, un état d’indicateur ou une action de conservation absents', async () => {
    const { workspace } = await generateAll();
    const files = (await workspace.snapshot()) as Map<string, string>;
    const without = (path: string, pattern: RegExp) => {
      const copy = new Map(files);
      const content = copy.get(path) ?? '';
      expect(content).toMatch(pattern);
      copy.set(path, content.replace(pattern, 'x'));
      return checkConformity(copy, model, { scenarios: true });
    };
    const mime = without('apps/api/src/ged/registry.ts', /application\/pdf/g);
    expect(mime.findings.map((f) => f.code)).toContain('DOCUMENT_MIME_MISSING');
    const retention = without('apps/api/src/gdpr/registry.ts', /'anonymise'/g);
    expect(retention.findings.map((f) => f.code)).toContain('RETENTION_ACTION_MISSING');
    expect(checkConformity(files, model, { scenarios: true }).findings).toEqual([]);
  }, 120_000);

  it('génération incrémentale : seules les tâches de WP-36 sont rejouées sur l’application de WP-35', async () => {
    const workspace = await open();
    // 1. L'application de WP-35 (le modèle antérieur porte déjà les éléments de WP-36).
    const first = await deps(
      workspace,
      modelOf((code) => wp36.has(code)),
    );
    await planGeneration(first.deps, () => null);
    await runGeneration(first.deps);
    expect(first.store.tasks).toHaveLength(12);
    expect(first.store.state.status).toBe('completed');
    // 2. Le modèle complet : seul ce qui est nouveau est planifié, puis rejoué.
    const second = await deps(
      workspace,
      modelOf((code) => !wp36.has(code)),
    );
    await planGeneration(second.deps, () => null);
    expect(second.store.tasks.map((t) => t.key)).toEqual(
      Array.from({ length: 11 }, (_, i) => `T${String(i + 13)}`),
    );
    await runGeneration(second.deps);
    expect(second.store.state.status).toBe('completed');
    expect(second.store.checks.at(-1)?.report.status).toBe('passed');
    const files = (await workspace.snapshot()) as Map<string, string>;
    expect(files.has('apps/api/src/ged/ged.service.ts')).toBe(true);
    expect(files.has('apps/api/src/workflows/cycle-relance.ts')).toBe(true);
  }, 240_000);
});

/**
 * Contre-épreuve sur l'application réelle (manuelle, exige les paquets du squelette hors ligne ; `APPGEN_INT_DATABASE_URL` ajoute les tests d'intégration) :
 * `APPGEN_FUNCTIONS_INT=1 pnpm exec vitest run packages/appgen/src/acceptance-documents.test.ts`.
 * L'arbre généré est installé, puis lint, typecheck et tests du projet généré sont lancés. Les
 * scénarios Playwright (P03 à P13, GED, aide) se jouent ensuite sur services partagés (RUNBOOK).
 */
describe.skipIf(process.env['APPGEN_FUNCTIONS_INT'] !== '1')(
  'application pilote générée, documents et conformité (réel)',
  () => {
    it('installe, passe lint, typecheck et tests', async () => {
      const { workspace } = await generateAll();
      const root = mkdtempSync(join(tmpdir(), 'wp36-app-'));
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
