import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { pilotAppModelSnapshot } from '@processia/test-fixtures';
import pg from 'pg';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-33-generation.png', import.meta.url));
const MISSION_NAME = 'Génération E2E du pilote';
const ADMIN_URL =
  process.env['DATABASE_TEST_URL'] ??
  'postgres://processia:processia@localhost:5432/processia_test';

/**
 * Génération du code (WP-33) : sur une mission dédiée dont le modèle de l'application est posé en
 * base (la conception arrive avec WP-29) et la phase `generation` positionnée, le consultant
 * prépare le plan, voit l'estimation, valide, constate la pause au plafond bas, relance avec un
 * nouveau plafond et lit le journal : un commit par tâche, le défaut du pilote corrigé en un tour.
 * Les contrôles sont simulés (`APPGEN_CHECKS=simulated`) : pas de conteneur dans ce parcours.
 * `E2E_SCREENSHOT=1` écrit la capture remise au PO.
 */
test.describe.configure({ mode: 'serial' });

let missionId = '';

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

  test('plan, plafond bas, pause, relance, journal des tâches', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/generation`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Génération de l’application' }),
    ).toBeVisible();
    await expect(page.getByTestId('generation-estimate')).toContainText('€');
    await expectNoSeriousViolations(page);

    // Plafond très bas : le plan se prépare, l'écriture s'arrête avant la première tâche.
    await page.getByRole('textbox', { name: /Plafond de coût/ }).fill('0,001');
    await page.getByTestId('generation-start').click();
    await expect(page.getByTestId('generation-approve')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('generation-plan-summary')).toBeVisible();
    await expect(page.getByTestId('generation-task')).toHaveCount(4);
    await page.getByTestId('generation-approve').click();
    await expect(page.getByTestId('generation-paused')).toBeVisible({ timeout: 60_000 });
    await expectNoSeriousViolations(page);

    // Relance avec un plafond large : les tâches s'écrivent, le défaut est corrigé en un tour.
    await page.getByRole('textbox', { name: /Plafond de coût/ }).fill('20');
    await page.getByTestId('generation-resume').click();
    await expect(page.getByTestId('generation-progress')).toContainText('4 sur 4', {
      timeout: 90_000,
    });
    // Pas de double annonce : le conteneur n'est pas une zone `status` et le bloc en compte au plus
    // une (celle du ProgressMeter, présente seulement pendant l'exécution).
    const progress = page.getByTestId('generation-progress');
    await expect(progress).not.toHaveAttribute('role', /.+/);
    expect(await progress.getByRole('status').count()).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('generation-fix-rounds')).toContainText('typecheck : 1');
    await expect(page.getByTestId('generation-check')).toHaveCount(2);
    // Le dernier passage est un tableau (contrôle, résultat) ; le précédent est replié.
    const passes = page.getByTestId('generation-check');
    await expect(passes.first().getByRole('table')).toBeVisible();
    await expect(passes.first().locator('details')).toHaveCount(0);
    const older = page.locator('details[data-testid="generation-check"]');
    await expect(older).toHaveCount(1);
    await expect(older).not.toHaveAttribute('open', '');
    await expect(older.locator('summary')).toContainText(/Passage \d+ : /);
    await older.locator('summary').click();
    await expect(older.getByRole('table')).toBeVisible();
    // Mode Simple : libellés lisibles, ni identifiant technique ni hash ; mode Expert : identifiants.
    await expect(page.locator('[data-testid="generation-check"] .mono')).toHaveCount(0);
    await expect(passes.first()).not.toContainText(/\([0-9a-f]{7,}\)/);
    await page.evaluate(() => window.localStorage.setItem('processia.mode', 'expert'));
    await page.reload();
    await expect(page.getByTestId('generation-check')).toHaveCount(2);
    await expect(page.locator('[data-testid="generation-check"] .mono').first()).toBeVisible();
    await page.evaluate(() => window.localStorage.removeItem('processia.mode'));
    await expect(page.getByTestId('generation-task')).toHaveCount(5);
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('mise en page : pas de défilement horizontal à 375, 768 et 1440 px', async ({ browser }) => {
    for (const width of [375, 768, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      await loginAnyState(page, ACCOUNTS.consultantA);
      await page.goto(`/missions/${missionId}/generation`);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Génération de l’application' }),
      ).toBeVisible();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      const shots = process.env['E2E_UI_SHOTS'];
      if (shots) await page.screenshot({ path: `${shots}/generation-${width}.png` });
      await context.close();
    }
  });

  test('le validateur n’a pas accès à la génération', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    const res = await page.request.get(`/api/missions/${missionId}/application/generations`);
    expect(res.status()).toBe(403);
    await context.close();
  });
});
