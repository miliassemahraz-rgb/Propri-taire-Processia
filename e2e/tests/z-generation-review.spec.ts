import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { pilotAppModelSnapshot } from '@processia/test-fixtures';
import pg from 'pg';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-34-relecture.png', import.meta.url));
const MISSION_NAME = 'Relecture E2E du pilote';
const ADMIN_URL =
  process.env['DATABASE_TEST_URL'] ??
  'postgres://processia:processia@localhost:5432/processia_test';

/**
 * Contrôles, relecture IA et relecture du consultant (WP-34) : la génération du pilote se termine
 * par la relecture IA ; la recette reste impossible tant que le consultant n'a pas approuvé la
 * révision ; une demande de correction produit une nouvelle révision qui exige une nouvelle
 * approbation. Contrôles du bac à sable simulés (`APPGEN_CHECKS=simulated`) ; les contrôles
 * de Processia (secrets, dépendances, accès, conformité) s'exécutent pour de bon.
 * `E2E_SCREENSHOT=1` écrit la capture remise au PO.
 */
test.describe.configure({ mode: 'serial' });

let missionId = '';
let generationId = '';

async function csrf(page: Page): Promise<Record<string, string>> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrfToken: string };
  return { 'x-csrf-token': me.csrfToken };
}

test.describe('Génération', () => {
  test.setTimeout(180_000);

  test('mission dédiée avec un modèle d’application en phase de génération', async ({
    browser,
  }) => {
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

    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      const snapshot = pilotAppModelSnapshot(missionId);
      await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
        missionId,
      ]);
      await admin.query(
        `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
         values ($1, 1, 0, $2, 'manual_edit', 'Modèle de démonstration')`,
        [missionId, JSON.stringify(snapshot)],
      );
      await admin.query(`update missions set phase = 'generation' where id = $1`, [missionId]);
    } finally {
      await admin.end();
    }
  });

  test('génération, relecture IA, différences, recette impossible sans approbation', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/generation`);
    await page.getByRole('textbox', { name: /Plafond de coût/ }).fill('20');
    await page.getByTestId('generation-start').click();
    await expect(page.getByTestId('generation-approve')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('generation-approve').click();
    await expect(page.getByTestId('generation-review')).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId('generation-review-finding').first()).toBeVisible();
    await expect(page.getByTestId('generation-recette')).toContainText('impossible');

    // La recette est refusée par l'API tant que le code n'est pas approuvé.
    const generations = (await (
      await page.request.get(`/api/missions/${missionId}/application/generations`)
    ).json()) as { generations: { id: string }[] };
    generationId = generations.generations[0]?.id ?? '';
    const gate = (await (
      await page.request.get(
        `/api/missions/${missionId}/application/generations/${generationId}/recette`,
      )
    ).json()) as { allowed: boolean; reason: string };
    expect(gate).toMatchObject({ allowed: false, reason: 'NOT_APPROVED' });

    await page.getByTestId('generation-diff-load').click();
    const first = page.getByTestId('generation-diff-file').first();
    await expect(first).toBeVisible();
    await first.locator('summary').click();
    await expect(first.locator('pre')).toBeVisible();
    await expectNoSeriousViolations(page);

    if (process.env['E2E_SCREENSHOT']) {
      await page.getByTestId('generation-review').scrollIntoViewIfNeeded();
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('demande de correction puis approbation de la nouvelle révision', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/generation`);
    await expect(page.getByTestId('generation-review')).toBeVisible();

    // Un message vide est refusé par la page.
    await page.getByTestId('generation-request-correction').click();
    await expect(page.getByText('Décrivez la correction attendue.')).toBeVisible();

    await page
      .getByRole('textbox', { name: /Correction demandée/ })
      .fill('Documente le contrôleur des dossiers.');
    await page.getByTestId('generation-request-correction').click();
    await expect(page.getByTestId('generation-decision')).toContainText('Correction demandée le', {
      timeout: 120_000,
    });
    await expect(page.getByTestId('generation-approve-code')).toBeVisible({ timeout: 120_000 });

    const before = await page.request.get(
      `/api/missions/${missionId}/application/generations/${generationId}/recette`,
    );
    expect(((await before.json()) as { allowed: boolean }).allowed).toBe(false);

    await page.getByTestId('generation-approve-code').click();
    await expect(page.getByTestId('generation-recette')).toContainText('est possible');
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('mise en page : pas de défilement horizontal à 375 px, diff ouverte', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/generation`);
    await page.getByTestId('generation-diff-load').click();
    await page.getByTestId('generation-diff-file').first().locator('summary').click();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('le validateur n’a pas accès à la relecture', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    const res = await page.request.get(
      `/api/missions/${missionId}/application/generations/${generationId}/diff`,
    );
    expect(res.status()).toBe(403);
    await context.close();
  });
});
