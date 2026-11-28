import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION } from '@processia/test-fixtures';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-22-optimisations.png', import.meta.url));
const EDITOR_NAME = 'Description du métier du client';
const MISSION_NAME = 'Optimisations E2E du pilote';

/**
 * TO-BE (préparation) (WP-22) : sur une mission dédiée dont l'AS-IS est validé et le diagnostic
 * fait (préparés par l'API), le consultant confirme des constats, lance la proposition
 * d'optimisations, lit gains, efforts et dépendances, compare la matrice et son tableau, voit
 * l'avant/après, ajuste par dialogue (dont un cycle qui bloque la soumission), confirme puis
 * soumet le TO-BE. `E2E_SCREENSHOT=1` écrit la capture remise au PO.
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

const card = (page: Page, code: string): Locator =>
  page.locator(`[data-testid="optimisation-card"][data-code="${code}"]`);

async function say(page: Page, text: string): Promise<Locator> {
  await page.getByRole('textbox', { name: 'Nouvelle demande' }).fill(text);
  await page.getByTestId('dialogue-send').click();
  const proposal = page.getByTestId('proposal').last();
  await expect(proposal).toBeVisible({ timeout: 30_000 });
  await expect(proposal).toHaveAttribute('data-status', 'pending');
  return proposal;
}

test.describe('TO-BE (préparation)', () => {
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

  test('préparation : AS-IS validé et diagnostic fait (par l’API)', async ({ browser }) => {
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
    const validate = async (kind: string): Promise<void> => {
      const submitted = await page.request.post(`${api}/submissions`, { headers, data: { kind } });
      expect(submitted.status(), await submitted.text()).toBe(201);
      const id = ((await submitted.json()) as { id: string }).id;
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
    await client.close();
    await consultant.close();
  });

  test('sans constat confirmé, la page invite à confirmer le diagnostic ; le validateur n’y a pas accès', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/cartographie`);
    await page
      .getByRole('navigation', { name: /mission/i })
      .getByRole('link', { name: 'TO-BE (préparation)' })
      .click();
    await expect(page).toHaveURL(new RegExp(`/missions/${missionId}/to-be$`));
    await expect(
      page.getByRole('heading', { level: 1, name: 'TO-BE (préparation)' }),
    ).toBeVisible();
    await expect(page.getByTestId('optimisations-need-findings')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('run-optimisations')).toBeDisabled();
    await expectNoSeriousViolations(page);
    const validator = await browser.newContext();
    const validatorPage = await validator.newPage();
    await loginAnyState(validatorPage, ACCOUNTS.validator);
    expect(
      (await validatorPage.request.get(`/api/missions/${missionId}/optimisations`)).status(),
    ).toBe(403);
    await validator.close();
    await context.close();
  });

  test('critère 1 : le consultant confirme les constats et lance la proposition : au moins six optimisations, une chaîne et une indépendante', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const headers = await csrf(page);
    const api = `/api/missions/${missionId}`;
    const model = (await (await page.request.get(`${api}/model`)).json()) as {
      model: { elements: Record<string, { kind: string; id: string }> };
    };
    for (const finding of Object.values(model.model.elements).filter((e) => e.kind === 'finding')) {
      const res = await page.request.post(`${api}/elements/${finding.id}/decision`, {
        headers,
        data: { decision: 'accept' },
      });
      expect(res.status(), await res.text()).toBe(201);
    }

    await page.goto(`/missions/${missionId}/to-be`);
    await expect(page.getByTestId('optimisations-summary')).toContainText('sans optimisation', {
      timeout: 30_000,
    });
    await page.getByTestId('run-optimisations').click();
    await expect(page.getByTestId('optimisation-card').first()).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId('optimisations-progress')).toHaveCount(0, { timeout: 120_000 });
    await expect(page.getByTestId('optimisations-failure')).toHaveCount(0);

    const cards = page.getByTestId('optimisation-card');
    expect(await cards.count()).toBeGreaterThanOrEqual(6);
    // Chaîne A ← B ← C : une optimisation dépend d'une autre qui dépend elle-même d'une troisième.
    const depends = await cards.evaluateAll((nodes) =>
      nodes.map((n) => ({
        code: n.getAttribute('data-code') ?? '',
        dependsOn: (n.querySelector('[data-testid="optimisation-depends"]')?.textContent ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter((x) => /^OPT-/.test(x)),
        requiredBy: (n.querySelector('[data-testid="optimisation-required-by"]')?.textContent ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter((x) => /^OPT-/.test(x)),
      })),
    );
    const chained = depends.find((d) => d.dependsOn.length > 0 && d.requiredBy.length > 0);
    expect(chained, 'une optimisation au milieu de la chaîne').toBeDefined();
    const independent = depends.find((d) => d.dependsOn.length === 0 && d.requiredBy.length === 0);
    expect(independent, 'une optimisation indépendante').toBeDefined();
    // Toutes sont à examiner : l'IA propose, le consultant décide.
    expect(
      await page.locator('[data-testid="optimisation-card"][data-status="hypothesis"]').count(),
    ).toBe(await cards.count());
    await context.close();
  });

  test('critère 2 : gain en fourchette, hypothèses de calcul dépliables, effort justifié', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const first = page.getByTestId('optimisation-card').first();
    await expect(first).toBeVisible({ timeout: 30_000 });
    await expect(first.getByTestId('optimisation-gain')).toContainText('Coût évité');
    await expect(first.getByTestId('optimisation-gain')).toContainText(' – ');
    await expect(first.getByTestId('optimisation-gain')).toContainText('€/an');
    await expect(first.getByTestId('optimisation-effort')).not.toBeEmpty();
    const assumptions = first.getByTestId('optimisation-assumptions');
    await assumptions.locator('summary').click();
    await expect(assumptions).toContainText('Volume annuel');
    await expect(assumptions).toContainText('Coût horaire chargé');
    await expect(assumptions).toContainText('Formule');
    await expect(assumptions.locator('[data-origin]').first()).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('critère 5 : la matrice et le tableau affichent les mêmes positions ; axe-core passe', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2200 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const section = page.getByTestId('matrix-section');
    await expect(section).toBeVisible({ timeout: 30_000 });
    const read = async (selector: string) =>
      section.locator(selector).evaluateAll((nodes) =>
        nodes
          .map((n) => ({
            code: n.getAttribute('data-code'),
            gain: n.getAttribute('data-gain'),
            effort: n.getAttribute('data-effort'),
            quick: n.getAttribute('data-quick-win'),
          }))
          .sort((a, b) => (a.code ?? '').localeCompare(b.code ?? '')),
      );
    const points = await read('[data-testid="matrix-point"]');
    const rows = await read('[data-testid="matrix-row"]');
    expect(points.length).toBeGreaterThanOrEqual(6);
    expect(points).toEqual(rows);
    // Les cartes disent la même chose que le tableau.
    for (const row of rows.slice(0, 4)) {
      await expect(card(page, row.code ?? '')).toHaveAttribute('data-gain', row.gain ?? '');
      await expect(card(page, row.code ?? '')).toHaveAttribute('data-effort', row.effort ?? '');
    }
    // Les gains rapides sont nommés en texte, dans le tableau et sur la carte.
    const quick = rows.filter((r) => r.quick === 'true');
    expect(quick.length).toBeGreaterThan(0);
    await expect(
      section.locator('[data-testid="matrix-row"][data-quick-win="true"]').first(),
    ).toContainText('Oui');
    await expect(card(page, quick[0]?.code ?? '').getByTestId('quick-win-badge')).toHaveText(
      'Gain rapide',
    );
    // Un clic sur le bouton du tableau mène au détail.
    const code = rows[0]?.code ?? '';
    await section.getByRole('button', { name: `Voir le détail de ${code}` }).click();
    await expect(card(page, code)).toHaveClass(/is-selected/);
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('« Voir avant / après » : le niveau modifié, avec les marqueurs en texte', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2000 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const first = page.getByTestId('optimisation-card').first();
    await expect(first).toBeVisible({ timeout: 30_000 });
    await first.getByTestId('before-after-toggle').click();
    const preview = first.getByTestId('before-after');
    await expect(preview).toBeVisible();
    await expect(preview.getByTestId('before-after-changes')).not.toBeEmpty();
    await expect(preview.getByTestId('simple-card').first()).toBeVisible();
    // Au moins un marqueur « Ajouté » ou « Modifié », écrit en texte.
    await expect(preview.locator('.map-tag--added, .map-tag--modified').first()).toBeVisible();
    await expectNoSeriousViolations(page);
    await first.getByTestId('before-after-toggle').click();
    await expect(preview).toHaveCount(0);
    await context.close();
  });

  test('ajustements par dialogue : effort et hypothèse de gain', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const target = page.getByTestId('optimisation-card').first();
    await expect(target).toBeVisible({ timeout: 30_000 });
    const code = (await target.getAttribute('data-code')) as string;

    const effort = await say(
      page,
      `l’effort de ${code} est de 4 parce que l’intégration est lourde`,
    );
    await expect(effort.getByTestId('proposal-changes')).toContainText('optimisation');
    // Rien n'est modifié avant « Appliquer ».
    await expect(card(page, code)).not.toHaveAttribute('data-effort', '4');
    await effort.getByTestId('proposal-apply').click();
    await expect(card(page, code)).toHaveAttribute('data-effort', '4', { timeout: 15_000 });
    await expect(card(page, code).getByTestId('optimisation-effort')).toContainText(
      'intégration est lourde',
    );

    const volume = await say(page, `le volume annuel de ${code} est de 9000`);
    await volume.getByTestId('proposal-apply').click();
    const assumptions = card(page, code).getByTestId('optimisation-assumptions');
    await expect(async () => {
      await assumptions.locator('summary').click();
      await expect(assumptions).toContainText('valeur du consultant');
    }).toPass({ timeout: 15_000 });
    await expect(assumptions).toContainText('9');
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('critère 3 : un cycle de dépendances bloque la soumission ; le retirer la débloque', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const cards = page.getByTestId('optimisation-card');
    await expect(cards.first()).toBeVisible({ timeout: 30_000 });
    // La plus longue chaîne : la racine (sans dépendance) et la dernière (qui en dépend, sans dépendante).
    const info = await cards.evaluateAll((nodes) =>
      nodes.map((n) => ({
        code: n.getAttribute('data-code') ?? '',
        dependsOn: (n.querySelector('[data-testid="optimisation-depends"]')?.textContent ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter((x) => /^OPT-/.test(x)),
        requiredBy: (n.querySelector('[data-testid="optimisation-required-by"]')?.textContent ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter((x) => /^OPT-/.test(x)),
      })),
    );
    const last = info.find((d) => d.dependsOn.length > 0 && d.requiredBy.length === 0);
    const root = info.find((d) => d.dependsOn.length === 0 && d.requiredBy.length > 0);
    expect(last).toBeDefined();
    expect(root).toBeDefined();
    const lastCode = last?.code ?? '';
    const rootCode = root?.code ?? '';
    await expect(page.getByTestId('optimisation-issues')).toHaveCount(0);

    const proposal = await say(page, `${rootCode} dépend de ${lastCode}`);
    await proposal.getByTestId('proposal-apply').click();
    const banner = page.getByTestId('optimisation-issues');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('Cycle de dépendances');
    await expect(banner).toContainText(rootCode);
    await expect(page.getByTestId('to-be-blocked')).toContainText('cycle');
    await expectNoSeriousViolations(page);

    // Confirmer une optimisation prise dans le cycle est refusé par le serveur.
    await card(page, rootCode)
      .getByRole('button', { name: `Confirmer ${rootCode}`, exact: true })
      .click();
    await expect(card(page, rootCode)).toHaveAttribute('data-status', 'hypothesis');

    // La soumission est bloquée, avec la raison.
    await page.getByTestId('submit-to_be').click();
    const dialog = page.getByTestId('submit-dialog');
    await expect(dialog).toContainText('cycle', { timeout: 15_000 });
    await expect(dialog.getByRole('button', { name: /^Soumettre la version/ })).toBeDisabled();
    await page.keyboard.press('Escape');

    // Retirer la dépendance rétablit le graphe.
    const fix = await say(page, `${rootCode} ne dépend plus de ${lastCode}`);
    await fix.getByTestId('proposal-apply').click();
    await expect(page.getByTestId('optimisation-issues')).toHaveCount(0, { timeout: 15_000 });
    await context.close();
  });

  test('le consultant rejette une optimisation, confirme les autres et soumet le TO-BE', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/to-be`);
    const cards = page.getByTestId('optimisation-card');
    await expect(cards.first()).toBeVisible({ timeout: 30_000 });
    const info = await cards.evaluateAll((nodes) =>
      nodes.map((n) => ({
        code: n.getAttribute('data-code') ?? '',
        free:
          !/OPT-/.test(
            n.querySelector('[data-testid="optimisation-depends"]')?.textContent ?? '',
          ) &&
          !/OPT-/.test(
            n.querySelector('[data-testid="optimisation-required-by"]')?.textContent ?? '',
          ),
      })),
    );
    const total = info.length;
    const rejected = info.find((d) => d.free)?.code ?? '';
    expect(rejected).not.toBe('');

    await card(page, rejected)
      .getByRole('button', { name: `Rejeter ${rejected}`, exact: true })
      .click();
    await page
      .getByRole('textbox', { name: 'Motif du rejet (facultatif)' })
      .fill('Déjà prévu au budget du client.');
    await page.getByRole('button', { name: 'Rejeter l’optimisation' }).click();
    await expect(card(page, rejected)).toHaveCount(0, { timeout: 15_000 });
    await expect(cards).toHaveCount(total - 1);

    // Confirmer les autres (les dépendances sont confirmées avant leurs dépendantes si besoin).
    const pending = page.locator('[data-testid="optimisation-card"][data-status="hypothesis"]');
    while ((await pending.count()) > 0) {
      const before = await pending.count();
      await pending.first().getByTestId('optimisation-confirm').click();
      await expect(pending).toHaveCount(before - 1, { timeout: 15_000 });
    }
    await expect(page.getByTestId('to-be-counts')).toContainText('0 à examiner');
    await expect(page.getByTestId('optimisation-issues')).toHaveCount(0);
    await expectNoSeriousViolations(page);

    await page.getByTestId('submit-to_be').click();
    const dialog = page.getByTestId('submit-dialog');
    await expect(dialog).toContainText('optimisations confirmées seront soumises', {
      timeout: 15_000,
    });
    await expect(dialog.getByRole('button', { name: /^Soumettre la version/ })).toBeEnabled();
    await expectNoSeriousViolations(page);
    await dialog.getByRole('button', { name: /^Soumettre la version/ }).click();
    await expect(page).toHaveURL(new RegExp(`/missions/${missionId}/validation$`), {
      timeout: 30_000,
    });
    const submissions = (await (
      await page.request.get(`/api/missions/${missionId}/submissions`)
    ).json()) as { kind: string; status: string }[];
    expect(submissions.some((s) => s.kind === 'to_be' && s.status === 'submitted')).toBe(true);
    await context.close();
  });
});
