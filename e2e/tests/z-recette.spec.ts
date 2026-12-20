import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { pilotRecetteModelSnapshot } from '@processia/test-fixtures';
import pg from 'pg';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-37-recette.png', import.meta.url));
const MISSION_NAME = 'Recette E2E du pilote';
const ADMIN_URL =
  process.env['DATABASE_TEST_URL'] ??
  'postgres://processia:processia@localhost:5432/processia_test';

/**
 * Recette de l'application générée (WP-37) : la recette du pilote se déroule dans le navigateur.
 * Génération du code (fournisseur factice, contrôles simulés), approbation, version 1 de la recette
 * avec ses scénarios, comptes et données fictives ; un scénario échoue et ouvre une demande de
 * correction ; la génération la traite, le consultant approuve la révision corrigée, la version 2
 * rejoue les scénarios, tous réussis (un avec réserve) ; clôture. `E2E_SCREENSHOT=1` écrit la
 * capture remise au PO.
 */
test.describe.configure({ mode: 'serial' });

let missionId = '';

async function csrf(page: Page): Promise<Record<string, string>> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrfToken: string };
  return { 'x-csrf-token': me.csrfToken };
}

async function noHorizontalScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

/** Note le scénario `index` (grand écran : panneau latéral). */
async function record(page: Page, index: number, status: string, comment?: string): Promise<void> {
  await page.getByTestId('recette-scenario-view').nth(index).click();
  const panel = page.getByTestId('recette-scenario-panel');
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: 'Résultat du scénario' }).click();
  await page.getByRole('option', { name: status }).click();
  if (comment !== undefined)
    await panel.getByRole('textbox', { name: /Commentaire/ }).fill(comment);
  await panel.getByTestId('recette-result-save').click();
  // Confirmation en ligne dans le panneau, sans notification qui s'empile.
  await expect(panel.getByTestId('recette-saved')).toHaveText('Résultat enregistré.');
  await expect(page.getByText('Résultat enregistré.')).toHaveCount(1);
}

test.describe('Recette', () => {
  test.setTimeout(240_000);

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
      const snapshot = pilotRecetteModelSnapshot(missionId);
      await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
        missionId,
      ]);
      await admin.query(
        `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
         values ($1, 1, 0, $2, 'manual_edit', 'Modèle de recette')`,
        [missionId, JSON.stringify(snapshot)],
      );
      await admin.query(`update missions set phase = 'generation' where id = $1`, [missionId]);
    } finally {
      await admin.end();
    }
  });

  test('sans code approuvé, la recette ne s’ouvre pas', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1200 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/recette`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Recette de l’application' }),
    ).toBeVisible();
    await expect(page.getByTestId('recette-gate')).toContainText('Aucune génération du code');
    await expect(page.getByTestId('recette-create')).toHaveCount(0);
    await expectNoSeriousViolations(page);

    // La génération se déroule depuis sa page ; le consultant approuve le code relu.
    await page.goto(`/missions/${missionId}/generation`);
    await page.getByRole('textbox', { name: /Plafond de coût/ }).fill('20');
    await page.getByTestId('generation-start').click();
    await expect(page.getByTestId('generation-approve')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('generation-approve').click();
    await expect(page.getByTestId('generation-review')).toBeVisible({ timeout: 120_000 });
    await page.goto(`/missions/${missionId}/recette`);
    await expect(page.getByTestId('recette-gate')).toContainText('Le code n’est pas approuvé');
    await expect(page.getByTestId('recette-create')).toHaveCount(0);
    await page.goto(`/missions/${missionId}/generation`);
    await page.getByTestId('generation-approve-code').click();
    await expect(page.getByTestId('generation-recette')).toContainText('est possible');
    await context.close();
  });

  test('version 1 : scénarios du modèle, comptes de test, données fictives ; un échec ouvre une correction', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1500 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/recette`);
    await expect(page.getByTestId('recette-gate')).toContainText('Le code est approuvé');
    await page.getByTestId('recette-create').click();
    await expect(page.getByTestId('recette-current')).toContainText('Version 1');
    await expect(page.getByTestId('recette-scenario-row')).toHaveCount(3);
    await expect(page.getByTestId('recette-counts')).toContainText('3 à dérouler sur 3');

    // Mode Simple : ni identifiant de test ni empreinte du code ; mode Expert : les deux.
    await page.getByTestId('recette-scenario-view').first().click();
    const panel = page.getByTestId('recette-scenario-panel');
    await expect(panel).not.toContainText('cycle:clore');
    await expect(panel).not.toContainText('Identifiant de test automatisé');
    await expect(page.getByTestId('recette-current')).not.toContainText(/Code [0-9a-f]{6}/);
    await page.getByText('Expert', { exact: true }).click();
    await expect(panel).toContainText('cycle:clore');
    await expect(page.getByTestId('recette-current')).toContainText(/Code [0-9a-f]{6}/);
    await page.getByText('Simple', { exact: true }).click();
    await expect(panel).not.toContainText('cycle:clore');
    await expect(page.getByTestId('recette-steps').locator('li')).toHaveCount(3);
    await expect(page.getByTestId('recette-steps')).toContainText('passe de « Ouvert » à « Clos »');
    await expectNoSeriousViolations(page);

    // Comptes de test et données fictives.
    await page.getByRole('tab', { name: 'Comptes de test' }).click();
    await expect(page.getByTestId('recette-account-row')).toHaveCount(2);
    await expect(page.getByTestId('recette-account-row').first()).toContainText(
      '@recette.example.test',
    );
    await expectNoSeriousViolations(page);
    await page.getByRole('tab', { name: 'Données fictives' }).click();
    await expect(page.getByTestId('recette-dataset')).toHaveCount(1);
    await expect(page.getByTestId('recette-dataset')).toContainText('Société Exemple');
    await expectNoSeriousViolations(page);
    await page.getByRole('tab', { name: 'Scénarios' }).click();

    // Un commentaire est exigé pour un échec.
    await page.getByTestId('recette-scenario-view').nth(1).click();
    await page
      .getByTestId('recette-scenario-panel')
      .getByRole('button', { name: 'Résultat du scénario' })
      .click();
    await page.getByRole('option', { name: 'Échec' }).click();
    await page.getByTestId('recette-result-save').click();
    await expect(page.getByText('Décrivez le constat')).toBeVisible();

    await record(page, 0, 'Réussi');
    await record(page, 1, 'Échec', 'Le refus ne prévient pas le chef de mission.');
    await record(page, 2, 'Réussi');
    await expect(page.getByTestId('recette-counts')).toContainText('1 en échec');
    // La clôture reste fermée tant qu'un scénario est en échec.
    await expect(page.getByTestId('recette-close-action')).toBeDisabled();

    await page.getByRole('tab', { name: /Corrections/ }).click();
    await expect(page.getByTestId('recette-correction')).toHaveCount(1);
    await expect(page.getByTestId('recette-correction')).toContainText(
      'Le refus ne prévient pas le chef de mission.',
    );
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.getByRole('tab', { name: 'Scénarios' }).click();
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('la correction passe par la génération ; la version 2 rejoue les scénarios', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1500 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/recette`);
    await page.getByRole('tab', { name: /Corrections/ }).click();
    await page
      .getByRole('textbox', { name: /Consigne complémentaire/ })
      .fill('Documente aussi le contrôleur.');
    await page.getByTestId('recette-corrections-handle').click();
    await expect(page.getByTestId('recette-correction')).toContainText('En cours de traitement');

    // Pas de nouvelle version avant l'approbation de la révision corrigée.
    await page.goto(`/missions/${missionId}/generation`);
    await expect(page.getByTestId('generation-approve-code')).toBeVisible({ timeout: 120_000 });
    await page.goto(`/missions/${missionId}/recette`);
    await expect(page.getByTestId('recette-gate')).toContainText('Le code n’est pas approuvé');
    await expect(page.getByTestId('recette-create')).toHaveCount(0);

    await page.goto(`/missions/${missionId}/generation`);
    await page.getByTestId('generation-approve-code').click();
    await expect(page.getByTestId('generation-recette')).toContainText('est possible');

    await page.goto(`/missions/${missionId}/recette`);
    await page.getByTestId('recette-create').click();
    await expect(page.getByTestId('recette-current')).toContainText('Version 2');
    await expect(page.getByTestId('recette-counts')).toContainText('3 à dérouler sur 3');
    // La notification d'ouverture ne masque jamais le bouton de clôture.
    await expect(page.getByText('Version de recette ouverte.')).toBeVisible();
    const closeButton = page.getByTestId('recette-close-action');
    await closeButton.scrollIntoViewIfNeeded();
    const covered = await closeButton.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !(top === el || el.contains(top));
    });
    expect(covered).toBe(false);
    await page.getByTestId('recette-scenario-view').nth(1).click();
    await expect(page.getByTestId('recette-previous')).toContainText('Échec');

    await record(page, 0, 'Accepté avec réserve', 'Libellé du bouton à revoir, accepté par le PO.');
    await record(page, 1, 'Réussi');
    await record(page, 2, 'Réussi');
    await expect(page.getByTestId('recette-counts')).toContainText('1 avec réserve');

    await page.getByRole('tab', { name: 'Versions' }).click();
    await expect(page.getByTestId('recette-version-row')).toHaveCount(2);
    await page.getByRole('tab', { name: /Corrections/ }).click();
    await page.getByTestId('recette-close-action').scrollIntoViewIfNeeded();
    await page
      .getByRole('textbox', { name: /Commentaire de clôture/ })
      .fill('Recette du pilote terminée.');
    await page.getByTestId('recette-close-action').click();
    await expect(page.getByTestId('recette-closed')).toContainText('Recette close le');
    await expect(page.getByTestId('recette-current')).toContainText('Close');
    await expect(page.getByTestId('recette-gate')).toContainText('déjà été recetté');
    // Un seul avis d'état : le badge à côté de la version, l'avis « déjà recetté », pas d'écho.
    await expect(page.getByTestId('recette-current')).not.toContainText('Environnement arrêté');
    await expect(page.getByTestId('recette-current')).not.toContainText('État :');
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('mise en page : 375 px sans défilement horizontal, scénario en dialogue', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/recette`);
    await expect(page.getByTestId('recette-current')).toBeVisible();
    await noHorizontalScroll(page);
    await expectNoSeriousViolations(page);
    // « Dérouler » du premier scénario est entièrement visible dans la fenêtre.
    const view = page.getByTestId('recette-scenario-view').first();
    const box = await view.boundingBox();
    expect(box).not.toBeNull();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375);
    await page.getByTestId('recette-scenario-view').first().click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByTestId('recette-steps')).toBeVisible();
    await noHorizontalScroll(page);
    await expectNoSeriousViolations(page);
    await page.keyboard.press('Escape');
    for (const name of ['Comptes de test', 'Données fictives', 'Versions']) {
      await page.getByRole('tab', { name }).click();
      if (name !== 'Versions') {
        // Le tableau défile dans son cadre : cadre focusable (clavier) et nommé.
        const frame = page.locator('.pr-table-wrap[role="region"]').first();
        await expect(frame).toHaveAttribute('tabindex', '0');
        await expect(frame).toHaveAttribute('aria-label', /\S/);
      }
      await noHorizontalScroll(page);
      await expectNoSeriousViolations(page);
    }
    await context.close();
  });

  test('le validateur n’a pas accès à la recette', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    const res = await page.request.get(`/api/missions/${missionId}/application/recette`);
    expect(res.status()).toBe(403);
    await page.goto(`/missions/${missionId}/recette`);
    await expect(page.getByText('La recette est réservée aux consultants')).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });
});
