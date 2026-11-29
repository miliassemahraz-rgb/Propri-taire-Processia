import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION } from '@processia/test-fixtures';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-24-exports.png', import.meta.url));
const EDITOR_NAME = 'Description du métier du client';
const MISSION_NAME = 'Exports E2E du pilote';
const MISSION_SLUG = 'exports-e2e-du-pilote';

/**
 * Page « Exports » (WP-24) sur une mission dédiée dont le pilote est préparé par l'API : verrouillée
 * avant l'AS-IS validé, rapport disponible avec un TO-BE non clos (et ZIP du TO-BE refusé), puis,
 * le TO-BE clos par le validateur, rapport Word, PDF et Excel produits depuis la page, téléchargés
 * et relus, ZIP BPMN de l'AS-IS et du TO-BE téléchargés. Validateur sans accès. axe-core à chaque
 * état. `E2E_SCREENSHOT=1` écrit la capture remise au PO.
 */
test.describe.configure({ mode: 'serial' });

let missionId = '';

async function csrf(page: Page): Promise<Record<string, string>> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrfToken: string };
  return { 'x-csrf-token': me.csrfToken };
}

async function paste(page: Page, text: string): Promise<void> {
  const editor = page.getByRole('textbox', { name: EDITOR_NAME });
  await editor.click();
  await editor.evaluate((node, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    node.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, text);
}

async function waitRun(page: Page, runId: string): Promise<void> {
  for (let i = 0; i < 600; i += 1) {
    const res = await page.request.get(`/api/missions/${missionId}/runs/${runId}`);
    const run = (await res.json()) as { status: string };
    if (run.status === 'succeeded') return;
    if (run.status === 'failed') throw new Error(`Exécution ${runId} en échec.`);
    await page.waitForTimeout(500);
  }
  throw new Error(`Exécution ${runId} non terminée.`);
}

async function saveDownload(page: Page, action: () => Promise<void>) {
  const [event] = await Promise.all([page.waitForEvent('download'), action()]);
  return { filename: event.suggestedFilename(), bytes: readFileSync(await event.path()) };
}

const PARTS = ['1. Analyse', '2. AS-IS', '3. Diagnostic', '4. TO-BE', '5. Gains estimés'];

test.describe('Page Exports : rapport de mission et ZIP BPMN', () => {
  test.setTimeout(420_000);

  let consultant: Page;
  let validatorPage: Page;
  let api = '';
  let headers: Record<string, string> = {};

  test('mission dédiée : un consultant et le validateur', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.manager);
    const csrfHeaders = await csrf(page);
    const clients = (await (await page.request.get('/api/clients')).json()) as { id: string }[];
    const created = await page.request.post('/api/missions', {
      headers: csrfHeaders,
      data: { clientId: clients[0]?.id, name: MISSION_NAME },
    });
    expect(created.status(), await created.text()).toBe(201);
    missionId = ((await created.json()) as { mission: { id: string } }).mission.id;
    api = `/api/missions/${missionId}`;
    const assignable = (await (
      await page.request.get(`/api/missions/${missionId}/assignable-users`)
    ).json()) as { id: string; email: string }[];
    for (const [email, missionRole] of [
      [ACCOUNTS.consultantA, 'consultant'],
      [ACCOUNTS.validator, 'validator'],
    ] as const) {
      const user = assignable.find((candidate) => candidate.email === email);
      expect(user, email).toBeDefined();
      const assigned = await page.request.put(`/api/missions/${missionId}/members`, {
        headers: csrfHeaders,
        data: { userId: user?.id, missionRole },
      });
      expect(assigned.status(), await assigned.text()).toBe(200);
    }
    await context.close();
  });

  test('avant la validation de l’AS-IS : la page explique pourquoi rien n’est possible', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    consultant = await context.newPage();
    await loginAnyState(consultant, ACCOUNTS.consultantA);
    await consultant.goto(`/missions/${missionId}/analyse`);
    await expect(consultant.getByText('Coédition active')).toBeVisible({ timeout: 15_000 });
    await paste(consultant, PILOT_DESCRIPTION);
    await consultant.getByRole('button', { name: 'Analyser', exact: true }).click();
    await expect(consultant.getByText('Analyse terminée')).toBeVisible({ timeout: 60_000 });
    headers = await csrf(consultant);

    // Phase « analyse » : tout est verrouillé.
    await consultant.goto(`/missions/${missionId}/exports`);
    await expect(consultant.getByRole('heading', { level: 1, name: 'Exports' })).toBeVisible();
    await expect(consultant.getByTestId('exports-blocked')).toContainText(
      'quand le client a validé le dossier d’analyse',
    );
    await expect(consultant.getByRole('button', { name: 'Rapport en Word' })).toBeDisabled();
    await expect(
      consultant.getByRole('button', { name: 'Télécharger le ZIP BPMN de l’AS-IS' }),
    ).toBeDisabled();
    await expectNoSeriousViolations(consultant);

    const validatorContext = await browser.newContext();
    validatorPage = await validatorContext.newPage();
    await loginAnyState(validatorPage, ACCOUNTS.validator);
  });

  async function validate(kind: string): Promise<void> {
    const submitted = await consultant.request.post(`${api}/submissions`, {
      headers,
      data: { kind },
    });
    expect(submitted.status(), await submitted.text()).toBe(201);
    const id = ((await submitted.json()) as { id: string }).id;
    const ok = await validatorPage.request.post(`${api}/submissions/${id}/validate`, {
      headers: await csrf(validatorPage),
      data: {},
    });
    expect(ok.status(), await ok.text()).toBe(200);
  }

  test('préparation par l’API : dossier validé, AS-IS validé, diagnostic, optimisations, TO-BE soumis', async () => {
    await validate('analysis_dossier');
    const flows = await consultant.request.post(`${api}/mapping/flows`, { headers, data: {} });
    expect(flows.status(), await flows.text()).toBe(201);
    await waitRun(consultant, ((await flows.json()) as { runId: string }).runId);

    // Dossier validé, AS-IS pas encore : la page le dit.
    await consultant.goto(`/missions/${missionId}/exports`);
    await expect(consultant.getByTestId('exports-blocked')).toContainText(
      'quand le client a validé l’AS-IS',
    );
    await expect(consultant.getByRole('button', { name: 'Rapport en Word' })).toBeDisabled();
    await expectNoSeriousViolations(consultant);

    const model = (await (await consultant.request.get(`${api}/model`)).json()) as {
      model: {
        elements: Record<
          string,
          { kind: string; level?: string; label: string; id: string; parentId?: string }
        >;
      };
    };
    const relance = Object.values(model.model.elements).find(
      (e) =>
        e.kind === 'activity' && e.level === 'task' && e.label === 'Relance des pièces manquantes',
    );
    expect(relance).toBeDefined();
    const detail = await consultant.request.post(`${api}/mapping/flows`, {
      headers,
      data: { detailTaskIds: [relance?.id] },
    });
    expect(detail.status(), await detail.text()).toBe(201);
    await waitRun(consultant, ((await detail.json()) as { runId: string }).runId);
    const overview = (await (await consultant.request.get(`${api}/mapping/processes`)).json()) as {
      processes: { id: string }[];
    };
    for (const process of overview.processes) {
      const res = await consultant.request.post(`${api}/mapping/processes/${process.id}/decision`, {
        headers,
        data: { decision: 'accept' },
      });
      expect([201, 409], await res.text()).toContain(res.status());
    }
    await consultant.request.post(`${api}/mapping/processes/${relance?.parentId}/decision`, {
      headers,
      data: { decision: 'accept', taskId: relance?.id },
    });
    await validate('as_is');

    const diagnostic = await consultant.request.post(`${api}/diagnostic/runs`, {
      headers,
      data: {},
    });
    expect(diagnostic.status(), await diagnostic.text()).toBe(201);
    await waitRun(consultant, ((await diagnostic.json()) as { runId: string }).runId);
    const afterDiagnostic = (await (await consultant.request.get(`${api}/model`)).json()) as {
      model: { elements: Record<string, { kind: string; id: string }> };
    };
    for (const finding of Object.values(afterDiagnostic.model.elements).filter(
      (e) => e.kind === 'finding',
    )) {
      const res = await consultant.request.post(`${api}/elements/${finding.id}/decision`, {
        headers,
        data: { decision: 'accept' },
      });
      expect(res.status(), await res.text()).toBe(201);
    }
    const proposed = await consultant.request.post(`${api}/optimisations/runs`, {
      headers,
      data: {},
    });
    expect(proposed.status(), await proposed.text()).toBe(201);
    await waitRun(consultant, ((await proposed.json()) as { runId: string }).runId);
    const withOptimisations = (await (await consultant.request.get(`${api}/model`)).json()) as {
      model: { elements: Record<string, { kind: string; id: string }> };
    };
    for (const o of Object.values(withOptimisations.model.elements).filter(
      (e) => e.kind === 'optimisation',
    )) {
      const res = await consultant.request.post(`${api}/optimisations/${o.id}/confirm`, {
        headers,
        data: {},
      });
      expect(res.status(), await res.text()).toBe(201);
    }
    const submitted = await consultant.request.post(`${api}/submissions`, {
      headers,
      data: { kind: 'to_be' },
    });
    expect(submitted.status(), await submitted.text()).toBe(201);
  });

  test('AS-IS validé, TO-BE non clos : rapport possible, ZIP du TO-BE refusé, validateur sans accès', async () => {
    await consultant.goto(`/missions/${missionId}/exports`);
    await expect(consultant.getByTestId('report-scope')).toContainText(
      'La validation du TO-BE n’est pas close',
    );
    await expect(consultant.getByRole('button', { name: 'Rapport en Word' })).toBeEnabled();
    await expect(
      consultant.getByRole('button', { name: 'Télécharger le ZIP BPMN de l’AS-IS' }),
    ).toBeEnabled();
    await expect(
      consultant.getByRole('button', { name: 'Télécharger le ZIP BPMN du TO-BE' }),
    ).toBeDisabled();
    await expect(consultant.getByTestId('bpmn-to_be')).toContainText('doit être close');
    await expectNoSeriousViolations(consultant);

    // Le validateur n'a pas la page : un message l'oriente vers le portail.
    await validatorPage.goto(`/missions/${missionId}/exports`);
    await expect(validatorPage.getByText('exports de travail sont réservés')).toBeVisible({
      timeout: 15_000,
    });
    await expectNoSeriousViolations(validatorPage);
    const denied = await validatorPage.request.get(`${api}/exports/bpmn.zip?scope=as_is`);
    expect(denied.status()).toBe(403);
  });

  test('le validateur refuse une optimisation (cascade), accepte le reste et clôt', async () => {
    const vHeaders = await csrf(validatorPage);
    const submissions = (await (await validatorPage.request.get(`${api}/submissions`)).json()) as {
      id: string;
      kind: string;
    }[];
    const sid = submissions.find((s) => s.kind === 'to_be')?.id ?? '';
    const review = (await (
      await validatorPage.request.get(`${api}/submissions/${sid}/to-be`)
    ).json()) as { optimisations: { id: string; code: string; dependents: { id: string }[] }[] };
    const root = review.optimisations.find((o) => o.dependents.length > 0);
    expect(root).toBeDefined();
    const preview = (await (
      await validatorPage.request.get(
        `${api}/submissions/${sid}/to-be/optimisations/${root?.id}/cascade`,
      )
    ).json()) as { affected: { id: string }[] };
    const refused = await validatorPage.request.post(
      `${api}/submissions/${sid}/to-be/optimisations/${root?.id}/decision`,
      {
        headers: vHeaders,
        data: {
          value: 'rejected',
          comment: 'Trop lourd cette année',
          cascadeIds: preview.affected.map((x) => x.id),
        },
      },
    );
    expect(refused.status(), await refused.text()).toBe(200);
    const skip = new Set([root?.id, ...preview.affected.map((x) => x.id)]);
    for (const o of review.optimisations) {
      if (skip.has(o.id)) continue;
      const res = await validatorPage.request.post(
        `${api}/submissions/${sid}/to-be/optimisations/${o.id}/decision`,
        { headers: vHeaders, data: { value: 'accepted' } },
      );
      expect(res.status(), await res.text()).toBe(200);
    }
    const closed = await validatorPage.request.post(`${api}/submissions/${sid}/to-be/close`, {
      headers: vHeaders,
      data: {},
    });
    expect(closed.status(), await closed.text()).toBe(200);
  });

  test('TO-BE clos : rapport Word, PDF et Excel produits depuis la page, téléchargés et relus', async () => {
    await consultant.goto(`/missions/${missionId}/exports`);
    await expect(consultant.getByTestId('report-scope')).toContainText(
      'TO-BE recomposé à la clôture de la validation',
    );
    const panel = consultant.getByTestId('export-panel-report');
    await expect(panel.getByText('Aucun fichier produit pour le moment.')).toBeVisible();

    const files: Record<string, { filename: string; bytes: Buffer }> = {};
    for (const [format, label] of [
      ['docx', 'Word'],
      ['xlsx', 'Excel'],
      ['pdf', 'PDF'],
    ] as const) {
      await panel.getByRole('button', { name: `Rapport en ${label}` }).click();
      await expect(consultant.getByText(`Le fichier ${label} est prêt.`)).toBeVisible({
        timeout: 120_000,
      });
      const row = panel
        .getByTestId('export-file')
        .filter({ has: consultant.getByRole('rowheader', { name: label }) });
      await expect(row).toHaveCount(1);
      files[format] = await saveDownload(consultant, () =>
        row.getByRole('button', { name: /^Télécharger le fichier/ }).click(),
      );
      expect(files[format]?.filename).toMatch(
        new RegExp(`^rapport-mission-${MISSION_SLUG}-v\\d+\\.${format}$`),
      );
    }
    await expect(panel.getByTestId('export-file')).toHaveCount(3);
    await expectNoSeriousViolations(consultant);

    // Word : cinq parties et un diagramme par niveau.
    const docx = files['docx']?.bytes as Buffer;
    const html = (await mammoth.convertToHtml({ buffer: docx })).value;
    for (const part of PARTS) expect(html).toContain(`>${part}</h1>`);
    for (const level of ['0', '1', '2']) expect(html).toContain(`Niveau ${level} :`);
    expect(html).toContain('Trop lourd cette année');
    // PDF : en-tête valide.
    expect(files['pdf']?.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    // Excel : la feuille « Optimisations ».
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(files['xlsx']?.bytes as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Optimisations');
    expect(sheet).toBeDefined();
    expect((sheet?.rowCount ?? 0) - 1).toBeGreaterThanOrEqual(6);

    // Le livrable de l'étape 1 n'est pas pollué par le rapport.
    await consultant.goto(`/missions/${missionId}/livrables`);
    await expect(consultant.getByText('Aucun fichier produit pour le moment.')).toBeVisible({
      timeout: 20_000,
    });
  });

  test('ZIP BPMN de l’AS-IS et du TO-BE : téléchargés depuis la page, un fichier par diagramme', async () => {
    await consultant.goto(`/missions/${missionId}/exports`);
    await expect(
      consultant.getByRole('button', { name: 'Télécharger le ZIP BPMN du TO-BE' }),
    ).toBeEnabled({ timeout: 20_000 });
    for (const [scope, label] of [
      ['as-is', 'de l’AS-IS'],
      ['to-be', 'du TO-BE'],
    ] as const) {
      const zip = await saveDownload(consultant, () =>
        consultant.getByRole('button', { name: `Télécharger le ZIP BPMN ${label}` }).click(),
      );
      expect(zip.filename).toMatch(new RegExp(`^bpmn-${scope}-${MISSION_SLUG}-v\\d+\\.zip$`));
      expect(zip.bytes.subarray(0, 2).toString('latin1')).toBe('PK');
      const dir = test.info().outputPath();
      const path = `${dir}/${zip.filename}`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, zip.bytes);
      const names = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' }).split('\n');
      expect(names).toContain('L0.bpmn');
      expect(names).toContain('cartographie-complete.bpmn');
      expect(names.filter((n) => n.startsWith('L1-')).length).toBeGreaterThan(5);
      expect(names.filter((n) => n.startsWith('L2-')).length).toBeGreaterThan(20);
    }
    await expect(consultant.getByText('L’archive BPMN du TO-BE est téléchargée.')).toBeVisible();
    await expectNoSeriousViolations(consultant);
    if (process.env['E2E_SCREENSHOT']) {
      await consultant.setViewportSize({ width: 1440, height: 1300 });
      await consultant.screenshot({ path: SCREENSHOT, fullPage: true });
    }
  });
});
