import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { pilotRecetteModelSnapshot } from '@processia/test-fixtures';
import pg from 'pg';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-39-versions.png', import.meta.url));
const DOCS_SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-40-versions.png', import.meta.url));
const SMALL_SCREENSHOT = fileURLToPath(
  new URL('../test-results/versions-390.png', import.meta.url),
);
const MISSION_NAME = 'Versions E2E du pilote';
const ADMIN_URL =
  process.env['DATABASE_TEST_URL'] ??
  'postgres://processia:processia@localhost:5432/processia_test';

/**
 * Versions de l'application (WP-39) : un paquet 1.0.0 sur le modèle 1, un modèle 2 qui renomme un
 * état, la correspondance proposée, corrigée et validée (script testé), puis le paquet 2.0.0 qui
 * embarque le plan. Chaque étape est contrôlée avec axe-core (aucune violation `serious` ou
 * `critical`). `E2E_SCREENSHOT=1` écrit la capture remise au PO.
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

/** Génération du code puis approbation, depuis la page Génération (fournisseur factice). */
async function generateAndApprove(page: Page): Promise<void> {
  await page.goto(`/missions/${missionId}/generation`);
  await page.getByRole('textbox', { name: /Plafond de coût/ }).fill('20');
  await page.getByTestId('generation-start').click();
  await expect(page.getByTestId('generation-approve')).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('generation-approve').click();
  await expect(page.getByTestId('generation-review')).toBeVisible({ timeout: 120_000 });
  await page.getByTestId('generation-approve-code').click();
  await expect(page.getByTestId('generation-recette')).toContainText('est possible');
}

/**
 * Génération du modèle 2 : la génération incrémentale n'existe pas encore (le fournisseur factice
 * rejoue l'enregistrement du pilote, que le dépôt refuse sur du code déjà écrit). La génération 2
 * (même branche, même révision approuvée) est donc posée en base.
 */
async function seedGenerationForModel(admin: pg.Client, model: number): Promise<void> {
  const src = (
    await admin.query<{ id: string }>(
      `select id from app_generations where mission_id = $1 order by created_at desc limit 1`,
      [missionId],
    )
  ).rows[0];
  const created = await admin.query<{ id: string }>(
    `insert into app_generations (mission_id, model_version, previous_model_version, status, cap_eur, spent_eur, branch, completed_at, created_by)
     select mission_id, $1::int, $1::int - 1, 'completed', cap_eur, spent_eur, branch, completed_at, created_by
       from app_generations where id = $2 returning id`,
    [model, src?.id],
  );
  const id = created.rows[0]?.id;
  await admin.query(
    `insert into app_generation_reviews (mission_id, generation_id, revision, verdict, summary, findings, cost_eur)
     select mission_id, $2, revision, verdict, summary, findings, cost_eur from app_generation_reviews where generation_id = $1`,
    [src?.id, id],
  );
  await admin.query(
    `insert into app_generation_approvals (mission_id, generation_id, revision, decision, message, acknowledged_findings, decided_by)
     select mission_id, $2, revision, decision, message, acknowledged_findings, decided_by from app_generation_approvals where generation_id = $1`,
    [src?.id, id],
  );
}

/** Modèle 2 : l'état « refuse » devient « rejete » (même libellé). */
function modelV2(snapshotV1: unknown): unknown {
  const snapshot = structuredClone(snapshotV1) as {
    version: number;
    elements: Record<
      string,
      { kind: string; states?: { key: string }[]; transitions?: { to: string }[] }
    >;
  };
  snapshot.version = 2;
  for (const element of Object.values(snapshot.elements)) {
    if (element.kind !== 'app_workflow') continue;
    for (const state of element.states ?? []) if (state.key === 'refuse') state.key = 'rejete';
    for (const transition of element.transitions ?? []) {
      if (transition.to === 'refuse') transition.to = 'rejete';
    }
  }
  return snapshot;
}

test.describe('Versions', () => {
  test.setTimeout(300_000);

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
      await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
        missionId,
      ]);
      await admin.query(
        `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
         values ($1, 1, 0, $2, 'manual_edit', 'Modèle 1')`,
        [missionId, JSON.stringify(pilotRecetteModelSnapshot(missionId))],
      );
      await admin.query(`update missions set phase = 'generation' where id = $1`, [missionId]);
    } finally {
      await admin.end();
    }
  });

  test('le validateur ne voit pas la page', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    await page.goto(`/missions/${missionId}/versions`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Versions de l’application' }),
    ).toBeVisible();
    await expect(page.getByText('réservées aux consultants')).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('premier paquet : aucun plan, le paquet 1.0.0 se construit', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1500 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await generateAndApprove(page);

    await page.goto(`/missions/${missionId}/versions`);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Versions de l’application' }),
    ).toBeVisible();
    await expect(page.getByTestId('versions-no-baseline')).toBeVisible();
    // Sans paquet plus ancien, le titre ne parle pas d'une version « – ».
    await expect(page.getByRole('heading', { level: 2, name: 'Premier paquet' })).toBeVisible();
    await expect(page.getByText('version –')).toHaveCount(0);
    await expectNoSeriousViolations(page);

    await page.getByTestId('versions-build').click();
    const row = page.getByTestId('versions-package-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('1.0.0');
    await expect(row).toHaveAttribute('data-state', 'ready', { timeout: 180_000 });
    await expect(page.getByRole('button', { name: /Télécharger le paquet 1\.0\.0/ })).toBeVisible();
    // La documentation (WP-40), dans sa colonne : un guide par rôle du modèle de recette, les écrans
    // réalisés ; sans capture, la commande qui les ajoute. Son archive se télécharge à part.
    await expect(page.getByRole('columnheader', { name: 'Documentation' })).toBeVisible();
    const documentation = page.getByTestId('versions-documentation');
    await expect(documentation).toContainText('Guides par rôle : 2');
    await expect(documentation).toContainText('Captures : 0');
    await expect(
      page.getByTestId('versions-captures-hint').locator('code', { hasText: 'capture-docs' }),
    ).toBeVisible();
    await expectNoSeriousViolations(page);
    const docsButton = page.getByRole('button', {
      name: 'Télécharger la documentation du paquet 1.0.0',
      exact: true,
    });
    await expect(docsButton).toHaveText('Télécharger la documentation');
    // Même style que « Télécharger » (variante secondaire).
    const download = page.getByRole('button', { name: /Télécharger le paquet 1\.0\.0/ });
    expect(await docsButton.getAttribute('class')).toBe(await download.getAttribute('class'));
    const answer = page.waitForResponse((response) => response.url().endsWith('/documentation'));
    await docsButton.click();
    const { url } = (await (await answer).json()) as { url: string };
    const archive = await page.request.get(url);
    expect(archive.status()).toBe(200);
    expect((await archive.body()).toString('latin1')).toContain('docs/guides/');
    if (process.env['E2E_SCREENSHOT']) {
      // Ni survol du bouton cliqué ni notification éphémère sur la capture.
      await page.mouse.move(0, 0);
      const toasts = page.locator('.pr-toast-close');
      while ((await toasts.count()) > 0) await toasts.first().click();
      await page.screenshot({ path: DOCS_SCREENSHOT });
    }
    await context.close();
  });

  test('le modèle 2 : correspondance proposée, corrigée, validée ; le paquet 2.0.0 embarque le plan', async ({
    browser,
  }) => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      // Les identifiants du modèle changent à chaque appel : la version 2 part de la version 1 posée.
      const snapshotV1 = (
        await admin.query<{ snapshot: unknown }>(
          `select snapshot from app_model_versions where mission_id = $1 and version = 1`,
          [missionId],
        )
      ).rows[0]?.snapshot;
      await admin.query(
        `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
         values ($1, 2, 1, $2, 'manual_edit', 'Modèle 2')`,
        [missionId, JSON.stringify(modelV2(snapshotV1))],
      );
      await admin.query(`update app_models set head_version = 2 where mission_id = $1`, [
        missionId,
      ]);
      await seedGenerationForModel(admin, 2);
    } finally {
      await admin.end();
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 2000 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);

    await page.goto(`/missions/${missionId}/versions`);
    // Un paquet existe pour un modèle plus ancien : le nouveau exige un plan validé.
    await expect(page.getByTestId('versions-need-plan')).toBeVisible();
    await expect(page.getByTestId('versions-build')).toBeDisabled();
    await page.getByTestId('versions-plan-create').click();
    const workflow = page.getByTestId('versions-workflow');
    await expect(workflow).toHaveCount(1);
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Brouillon');
    await expect(page.getByTestId('versions-state-row')).toHaveCount(3);
    // La plateforme a rapproché « refuse » de « rejete » par le libellé.
    await expect(
      page.getByTestId('versions-state-row').filter({ hasText: 'refuse' }),
    ).toContainText('rejete');
    await expectNoSeriousViolations(page);

    // Le nom de la table vient du code généré (lu dans ses migrations) : le consultant la choisit.
    const table = 'client_files';
    await expect(page.getByTestId('versions-plan-validate')).toBeDisabled();
    await expect(page.getByTestId('versions-issues')).toContainText('choisissez la table');
    await workflow.getByRole('button', { name: /Table des dossiers/ }).click();
    await page.getByRole('option', { name: table, exact: true }).click();
    await expect(page.getByText('Modifications non enregistrées.')).toBeVisible();
    await expectNoSeriousViolations(page);
    await page.getByTestId('versions-plan-save').click();
    await expect(page.getByText('Modifications enregistrées.')).toBeVisible();
    // La colonne d'état par défaut (« state ») n'existe pas dans la table du pilote : l'anomalie
    // est signalée, le consultant choisit une colonne de la table.
    await expect(page.getByTestId('versions-issues')).toContainText(
      'la colonne choisie n’existe pas',
    );
    await workflow.getByRole('button', { name: /Colonne de l’état/ }).click();
    await page.getByRole('option', { name: 'control_level', exact: true }).click();
    await expectNoSeriousViolations(page);
    await page.getByTestId('versions-plan-save').click();
    await expect(page.getByTestId('versions-issues')).toHaveCount(0);

    await page.getByTestId('versions-plan-validate').click();
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Validé', {
      timeout: 60_000,
    });
    await expect(page.getByTestId('versions-test')).toContainText('Script testé sur une copie');
    await page.getByTestId('versions-script').locator('summary').click();
    await expect(page.getByTestId('versions-script')).toContainText('MIGRATION_STATE_UNKNOWN');
    await expectNoSeriousViolations(page);

    // Plan validé et non modifié : « Valider » n'est plus une action, l'étape suivante est proposée.
    await expect(page.getByTestId('versions-plan-validate')).toBeDisabled();
    await expect(page.getByTestId('versions-plan-validate')).toHaveText('Correspondance validée');
    await page.getByTestId('versions-next-step').click();
    await expect(page.getByTestId('versions-build')).toBeFocused();

    // Rafraîchir un plan validé demande confirmation ; annuler le laisse validé.
    await page.getByTestId('versions-plan-refresh').click();
    const dialog = page.getByRole('dialog', { name: 'Rafraîchir le plan validé ?' });
    await expect(dialog).toContainText('remet en brouillon');
    await expectNoSeriousViolations(page);
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Validé');

    // Le libellé des listes d'états reste le nom accessible, sans être affiché.
    const stateLabel = page.getByText('Nouvel état de « refuse »', { exact: true });
    await expect(page.getByRole('button', { name: /Nouvel état de « refuse »/ })).toBeVisible();
    expect((await stateLabel.boundingBox())?.width ?? 0).toBeLessThanOrEqual(1);

    // Le choix « fin sur l'ancienne version » bascule en versions parallèles.
    await workflow.getByRole('button', { name: /Dossiers en cours de ce circuit/ }).click();
    await page.getByRole('option', { name: 'Terminer sur l’ancienne version' }).click();
    await page.getByTestId('versions-plan-save').click();
    await expect(page.getByTestId('versions-plan-mode')).toContainText(
      'contient les deux applications',
    );
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Brouillon');
    await expectNoSeriousViolations(page);
    await workflow.getByRole('button', { name: /Dossiers en cours de ce circuit/ }).click();
    await page.getByRole('option', { name: 'Migrer vers la nouvelle version' }).click();
    await page.getByTestId('versions-plan-save').click();
    await expect(page.getByTestId('versions-plan-mode')).toContainText('Tous les circuits migrent');
    // Rafraîchir le plan relit les tables du code approuvé : il repasse en brouillon.
    await page.getByTestId('versions-plan-refresh').click();
    // Brouillon : pas de confirmation à ce stade, le plan vient d'être modifié.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Tables relues depuis le code approuvé')).toBeVisible();
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Brouillon');
    await expectNoSeriousViolations(page);
    await page.getByTestId('versions-plan-validate').click();
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Validé', {
      timeout: 60_000,
    });

    // Plan validé : le paquet 2.0.0 se construit.
    await expect(page.getByTestId('versions-need-plan')).toHaveCount(0);
    await page.getByTestId('versions-build').click();
    await expect(page.getByTestId('versions-package-row')).toHaveCount(2);
    await expect(
      page.getByTestId('versions-package-row').filter({ hasText: '2.0.0' }),
    ).toHaveAttribute('data-state', 'ready', { timeout: 180_000 });
    await expect(
      page.getByTestId('versions-page').locator('code', { hasText: 'processia-app retire' }),
    ).toBeVisible();
    // Le paquet du modèle 2 existe : plus d'étape suivante à proposer.
    await expect(page.getByTestId('versions-next-step')).toHaveCount(0);
    // Confirmer le rafraîchissement d'un plan validé le remet en brouillon.
    await page.getByTestId('versions-plan-refresh').click();
    await page.getByRole('button', { name: 'Rafraîchir et remettre en brouillon' }).click();
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Brouillon');
    await page.getByTestId('versions-plan-validate').click();
    await expect(page.getByTestId('versions-plan-status')).toHaveText('Validé', {
      timeout: 60_000,
    });
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      // Les notifications éphémères masqueraient la page sur la capture.
      const toasts = page.locator('.pr-toast-close');
      while ((await toasts.count()) > 0) await toasts.first().click();
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('petit écran : aucun défilement horizontal et aucune violation', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/versions`);
    await expect(page.getByTestId('versions-workflow')).toBeVisible();
    await noHorizontalScroll(page);
    // Le tableau des états passe en pile : chaque liste est entière dans la fenêtre, avec son
    // libellé affiché puisque l'en-tête de colonne ne l'est plus.
    const lists = page.getByTestId('versions-state-row').getByRole('button');
    await expect(lists).toHaveCount(3);
    for (const list of await lists.all()) {
      const box = await list.boundingBox();
      expect(box).not.toBeNull();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    }
    const label = page.getByText('Nouvel état de « refuse »', { exact: true });
    expect((await label.boundingBox())?.width ?? 0).toBeGreaterThan(1);
    // Paquets : « Modèle n » et la date tiennent sur une ligne (le tableau défile dans sa région).
    const short = page.getByTestId('versions-package-row').locator('.versions-nowrap');
    await expect(short).toHaveCount(4);
    for (const cell of await short.all()) {
      const lines = await cell.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set(Array.from(range.getClientRects()).map((rect) => Math.round(rect.top))).size;
      });
      expect(lines).toBe(1);
    }
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.screenshot({ path: SMALL_SCREENSHOT, fullPage: true });
    }
    await context.close();
  });
});
