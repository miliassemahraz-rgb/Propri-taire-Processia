import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION, buildPilotAppModel } from '@processia/test-fixtures';
import pg from 'pg';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

type PilotToBe = Parameters<typeof buildPilotAppModel>[0];
const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-30-maquettes.png', import.meta.url));
const EDITOR_NAME = 'Description du métier du client';
const MISSION_NAME = 'Maquettes E2E du pilote';
const ADMIN_URL =
  process.env['DATABASE_TEST_URL'] ??
  'postgres://processia:processia@localhost:5432/processia_test';

/**
 * Maquettes interactives et validation de la conception (WP-30) : sur une mission dédiée dont le
 * TO-BE du pilote est clos (préparé par l'API) et dont le modèle de l'application est posé en base
 * (tout confirmé : les 99 décisions de WP-29 ont leur propre parcours), le consultant génère les
 * maquettes (fournisseur factice), les consulte dans le cadre isolé, soumet la conception ; le
 * validateur la commente, la refuse, puis la valide à la seconde soumission : la génération, fermée
 * jusque-là, s'ouvre. `E2E_SCREENSHOT=1` écrit la capture remise au PO.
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

test.describe('Maquettes et validation de la conception', () => {
  test.setTimeout(300_000);

  test('mission dédiée : un consultant et le validateur', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.manager);
    const headers = await csrf(page);
    const clients = (await (await page.request.get('/api/clients')).json()) as { id: string }[];
    const created = await page.request.post('/api/missions', {
      headers,
      data: { clientId: clients[0]?.id, name: MISSION_NAME },
    });
    expect(created.status(), await created.text()).toBe(201);
    missionId = ((await created.json()) as { mission: { id: string } }).mission.id;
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
        headers,
        data: { userId: user?.id, missionRole },
      });
      expect(assigned.status(), await assigned.text()).toBe(200);
    }
    await context.close();
  });

  test('préparation : TO-BE clos par le validateur, modèle de l’application confirmé', async ({
    browser,
  }) => {
    const consultant = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await consultant.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/analyse`);
    await expect(page.getByText('Coédition active')).toBeVisible({ timeout: 15_000 });
    await paste(page, PILOT_DESCRIPTION);
    await page.getByRole('button', { name: 'Analyser', exact: true }).click();
    await expect(page.getByText('Analyse terminée')).toBeVisible({ timeout: 60_000 });
    const headers = await csrf(page);
    const api = `/api/missions/${missionId}`;

    const client = await browser.newContext();
    const validatorPage = await client.newPage();
    await loginAnyState(validatorPage, ACCOUNTS.validator);
    const submit = async (kind: string): Promise<string> => {
      const submitted = await page.request.post(`${api}/submissions`, { headers, data: { kind } });
      expect(submitted.status(), await submitted.text()).toBe(201);
      return ((await submitted.json()) as { id: string }).id;
    };
    const validate = async (kind: string): Promise<void> => {
      const id = await submit(kind);
      const ok = await validatorPage.request.post(`${api}/submissions/${id}/validate`, {
        headers: await csrf(validatorPage),
        data: {},
      });
      expect(ok.status(), await ok.text()).toBe(200);
    };
    await validate('analysis_dossier');

    const flows = await page.request.post(`${api}/mapping/flows`, { headers, data: {} });
    expect(flows.status(), await flows.text()).toBe(201);
    await waitRun(page, ((await flows.json()) as { runId: string }).runId);
    const model = (await (await page.request.get(`${api}/model`)).json()) as {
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
    const detail = await page.request.post(`${api}/mapping/flows`, {
      headers,
      data: { detailTaskIds: [relance?.id] },
    });
    expect(detail.status(), await detail.text()).toBe(201);
    await waitRun(page, ((await detail.json()) as { runId: string }).runId);
    const overview = (await (await page.request.get(`${api}/mapping/processes`)).json()) as {
      processes: { id: string }[];
    };
    for (const process of overview.processes) {
      const res = await page.request.post(`${api}/mapping/processes/${process.id}/decision`, {
        headers,
        data: { decision: 'accept' },
      });
      expect([201, 409], await res.text()).toContain(res.status());
    }
    await page.request.post(`${api}/mapping/processes/${relance?.parentId}/decision`, {
      headers,
      data: { decision: 'accept', taskId: relance?.id },
    });
    await validate('as_is');

    const diagnostic = await page.request.post(`${api}/diagnostic/runs`, { headers, data: {} });
    expect(diagnostic.status(), await diagnostic.text()).toBe(201);
    await waitRun(page, ((await diagnostic.json()) as { runId: string }).runId);
    const afterDiagnostic = (await (await page.request.get(`${api}/model`)).json()) as {
      model: { elements: Record<string, { kind: string; id: string }> };
    };
    for (const finding of Object.values(afterDiagnostic.model.elements).filter(
      (e) => e.kind === 'finding',
    )) {
      const res = await page.request.post(`${api}/elements/${finding.id}/decision`, {
        headers,
        data: { decision: 'accept' },
      });
      expect(res.status(), await res.text()).toBe(201);
    }
    const proposed = await page.request.post(`${api}/optimisations/runs`, { headers, data: {} });
    expect(proposed.status(), await proposed.text()).toBe(201);
    await waitRun(page, ((await proposed.json()) as { runId: string }).runId);
    const withOptimisations = (await (await page.request.get(`${api}/model`)).json()) as {
      model: { elements: Record<string, { kind: string; id: string }> };
    };
    for (const o of Object.values(withOptimisations.model.elements).filter(
      (e) => e.kind === 'optimisation',
    )) {
      const res = await page.request.post(`${api}/optimisations/${o.id}/confirm`, {
        headers,
        data: {},
      });
      expect(res.status(), await res.text()).toBe(201);
    }

    const toBeId = await submit('to_be');
    const vHeaders = await csrf(validatorPage);
    const toBeApi = `${api}/submissions/${toBeId}/to-be`;
    const review = (await (await validatorPage.request.get(toBeApi)).json()) as {
      optimisations: { id: string }[];
    };
    for (const o of review.optimisations) {
      const res = await validatorPage.request.post(`${toBeApi}/optimisations/${o.id}/decision`, {
        headers: vHeaders,
        data: { value: 'accepted' },
      });
      expect(res.status(), await res.text()).toBe(200);
    }
    const closed = await validatorPage.request.post(`${toBeApi}/close`, {
      headers: vHeaders,
      data: {},
    });
    expect(closed.status(), await closed.text()).toBe(200);

    // Le TO-BE clos sert de base au modèle de l'application du pilote, posé en base tout confirmé.
    const finalToBe = (await (await page.request.get(`${api}/model`)).json()) as {
      model: PilotToBe;
    };
    const appModel = {
      ...buildPilotAppModel(finalToBe.model),
      missionId,
      version: 1,
    };
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
        missionId,
      ]);
      await admin.query(
        `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
         values ($1, 1, 0, $2, 'manual_edit', 'Modèle du pilote')`,
        [missionId, JSON.stringify(appModel)],
      );
    } finally {
      await admin.end();
    }
    await client.close();
    await consultant.close();
  });

  test('génération fermée, maquettes générées puis consultées dans un cadre isolé', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1600 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const generation = await page.request.get(`/api/missions/${missionId}/application/generations`);
    expect(generation.status()).toBe(409);

    await page.goto(`/missions/${missionId}/maquettes`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Maquettes de l’application' }),
    ).toBeVisible();
    await expect(page.getByTestId('mockups-run')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('mockup-row').first()).toHaveAttribute('data-state', 'missing');
    await expectNoSeriousViolations(page);

    await page.getByTestId('mockups-run').click();
    await expect(page.getByTestId('mockups-summary')).toContainText('sur', { timeout: 120_000 });
    await expect
      .poll(async () => page.locator('[data-testid="mockup-row"][data-state="ready"]').count(), {
        timeout: 120_000,
      })
      .toBeGreaterThan(5);
    await expect(page.locator('[data-testid="mockup-row"]:not([data-state="ready"])')).toHaveCount(
      0,
    );

    // Une maquette de liste s'affiche dans un cadre sans aucune permission.
    await page
      .getByRole('button', { name: /Voir la maquette de SCR-01 Liste/ })
      .first()
      .click();
    const frame = page.getByTestId('mockup-frame');
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute('sandbox', '');
    // Grand écran : l'aperçu est un panneau collant à côté du tableau, visible sans défiler.
    const panel = page.getByTestId('mockups-preview');
    await expect(panel).toBeInViewport();
    await expect(frame).toBeInViewport();
    await expect(panel).not.toHaveAttribute('aria-live', /.+/);
    await expect(page.getByTestId('mockup-row').first()).toHaveAttribute('aria-current', 'true');
    await expect(page.locator('[data-testid="mockup-row"][aria-selected]')).toHaveCount(0);
    const inner = page.frameLocator('[data-testid="mockup-frame"]');
    await expect(inner.getByRole('table').first()).toBeVisible();
    // L'interactivité est faite de CSS : « Ouvrir » affiche la fiche de la ligne.
    await inner.getByText('Ouvrir').first().click();
    await expect(inner.getByRole('region', { name: /Détail/ }).first()).toBeVisible();
    await expectNoSeriousViolations(page);

    if (process.env['E2E_SCREENSHOT']) {
      // La capture montre l'aperçu dans son cadre (une capture pleine page laisse le cadre vide).
      await page.getByRole('heading', { name: /^Maquette de SCR-01/ }).scrollIntoViewIfNeeded();
      await page.evaluate(() => window.scrollBy(0, 250));
      await page.screenshot({ path: SCREENSHOT });
    }
    await context.close();
  });

  test('le consultant soumet la conception', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/maquettes`);
    await page.getByTestId('submit-app_design').click();
    await expect(page.getByTestId('submit-dialog')).toContainText('maquettes');
    await page.getByRole('button', { name: /^Soumettre la version/ }).click();
    await page.waitForURL(`**/missions/${missionId}/validation`);
    await expect(page.getByTestId('design-panel')).toBeVisible({ timeout: 30_000 });
    await context.close();
  });

  test('le validateur commente, refuse, puis valide à la seconde soumission', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('design-panel')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('mockup-frame')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('mockup-frame')).toHaveAttribute('sandbox', '');
    await expectNoSeriousViolations(page);

    await page
      .getByRole('textbox', { name: 'Votre commentaire' })
      .first()
      .fill('Le bouton principal doit ressortir.');
    await page.getByRole('button', { name: 'Envoyer' }).first().click();
    await expect(page.getByText('Le bouton principal doit ressortir.')).toBeVisible();

    // Refus : le commentaire est obligatoire.
    await page.getByTestId('design-refuse').click();
    await page.getByRole('button', { name: 'Confirmer le refus' }).click();
    await expect(page.getByText('Le commentaire est obligatoire.')).toBeVisible();
    await page
      .getByRole('textbox', { name: /Ce qu’il faut revoir/ })
      .fill('Revoir le tableau de bord.');
    await page.getByRole('button', { name: 'Confirmer le refus' }).click();
    await expect(page.getByTestId('refused-banner')).toContainText('Revoir le tableau de bord.', {
      timeout: 30_000,
    });
    const locked = await page.request.get(`/api/missions/${missionId}/application/generations`);
    expect(locked.status()).toBe(403);
    await context.close();

    // Le consultant resoumet (manche 2), le validateur valide.
    const consultant = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
    const cPage = await consultant.newPage();
    await loginAnyState(cPage, ACCOUNTS.consultantA);
    await cPage.goto(`/missions/${missionId}/maquettes`);
    await cPage.getByTestId('submit-app_design').click();
    await cPage.getByRole('button', { name: /^Soumettre la version/ }).click();
    await cPage.waitForURL(`**/missions/${missionId}/validation`);
    await consultant.close();

    const again = await browser.newContext({ viewport: { width: 1440, height: 1800 } });
    const vPage = await again.newPage();
    await loginAnyState(vPage, ACCOUNTS.validator);
    await vPage.goto(`/missions/${missionId}/validation`);
    await expect(vPage.getByTestId('submission-title')).toContainText('n°2', { timeout: 30_000 });
    await vPage.getByTestId('design-validate').click();
    await vPage.getByRole('button', { name: 'Confirmer la validation' }).click();
    await expect(vPage.getByTestId('validated-banner')).toBeVisible({ timeout: 30_000 });
    await expect(vPage.getByTestId('validated-banner')).toContainText('Conception validée le');
    await expect(vPage.getByTestId('validated-banner')).toContainText(
      'La génération de l’application est ouverte.',
    );
    await expect(vPage.getByTestId('validated-banner')).not.toContainText('cartographie');
    await expectNoSeriousViolations(vPage);
    await again.close();
  });

  test('la génération est ouverte après la validation', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const res = await page.request.get(`/api/missions/${missionId}/application/generations`);
    expect(res.status()).toBe(200);
    await page.goto(`/missions/${missionId}/maquettes`);
    await expect(page.getByTestId('design-validated')).toBeVisible({ timeout: 30_000 });
    await context.close();
  });

  test('téléphone : tableau lisible sans défilement, aperçu dans un dialogue', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/maquettes`);
    const view = page.getByRole('button', { name: /Voir la maquette de SCR-01 Liste/ });
    await expect(view).toBeVisible({ timeout: 30_000 });
    await view.scrollIntoViewIfNeeded();
    await expect(view).toBeInViewport({ ratio: 1 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    // Le tableau tient dans la page : ni défilement interne, ni code sur deux lignes.
    expect(
      await page.evaluate(() => {
        const wrap = document.querySelector('.mockups-list .pr-table-wrap');
        return wrap !== null && wrap.scrollWidth <= wrap.clientWidth;
      }),
    ).toBe(true);
    const code = page.getByRole('rowheader', { name: 'SCR-01' });
    // Le code ne revient jamais à la ligne.
    expect(await code.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe('nowrap');
    await expect(page.getByRole('columnheader', { name: 'Rôles' })).toBeHidden();
    await expect(page.getByRole('columnheader', { name: 'Découle de' })).toBeHidden();
    await expectNoSeriousViolations(page);

    await view.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('mockup-frame')).toBeVisible();
    await expect(dialog).toContainText('Rôles');
    await expect(dialog).toContainText('Découle de');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    await expectNoSeriousViolations(page);
    await dialog.getByRole('button', { name: 'Fermer' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(view).toBeFocused();
    await context.close();
  });

  test('réduire la fenêtre après un choix sur bureau n’ouvre aucun dialogue', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/maquettes`);
    const view = page.getByRole('button', { name: /Voir la maquette de SCR-01 Liste/ });
    await expect(view).toBeVisible({ timeout: 30_000 });
    await view.click();
    await expect(page.getByTestId('mockups-preview')).toBeVisible();
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(page.getByTestId('mockups-preview')).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(
      await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') ?? null),
    ).toBe(null);
    await context.close();
  });

  test('mise en page : pas de défilement horizontal à 375, 768 et 1440 px', async ({ browser }) => {
    for (const width of [375, 768, 1440]) {
      for (const consultantView of [true, false]) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        const page = await context.newPage();
        await loginAnyState(page, consultantView ? ACCOUNTS.consultantA : ACCOUNTS.validator);
        await page.goto(
          consultantView ? `/missions/${missionId}/maquettes` : `/missions/${missionId}/validation`,
        );
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        if (consultantView) {
          await page
            .getByRole('button', { name: /Voir la maquette de SCR-01 Liste/ })
            .first()
            .click();
          await expect(page.getByTestId('mockup-frame')).toBeVisible();
        } else {
          await expect(page.getByTestId('design-panel')).toBeVisible({ timeout: 30_000 });
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
          `${width}px ${consultantView ? 'consultant' : 'validateur'}`,
        ).toBe(true);
        await context.close();
      }
    }
  });
});
