import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION } from '@processia/test-fixtures';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(new URL('../../docs/wp/WP-29-conception.png', import.meta.url));
const EDITOR_NAME = 'Description du métier du client';
const MISSION_NAME = 'Conception E2E du pilote';

/**
 * Conception de l'application (WP-29) : sur une mission dédiée dont le TO-BE du pilote est clos
 * (préparé par l'API), la page est verrouillée tant que la phase `application` n'est pas atteinte ;
 * ensuite le consultant propose le modèle (fournisseur factice, tout en hypothèse), confirme et
 * rejette des éléments, modifie le modèle par le dialogue (rien n'est appliqué avant « Appliquer »)
 * et consulte l'historique. `E2E_SCREENSHOT=1` écrit la capture remise au PO.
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

interface ApplicationDto {
  headVersion: number;
  model: { elements: Record<string, { kind: string; label: string; status: { value: string } }> };
}

test.describe('Conception de l’application', () => {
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

  test('avant la phase : la page est verrouillée (409 PHASE_LOCKED)', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const res = await page.request.get(`/api/missions/${missionId}/application`);
    expect(res.status()).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('PHASE_LOCKED');
    await page.goto(`/missions/${missionId}/conception`);
    await expect(page.getByTestId('application-locked')).toBeVisible({ timeout: 30_000 });
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('préparation : TO-BE clos par le validateur (par l’API)', async ({ browser }) => {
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

    // Le validateur accepte tout et clôt le TO-BE : la mission passe en phase « application ».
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
    await client.close();
    await consultant.close();
  });

  test('critères : proposition en hypothèses, décisions, dialogue (Appliquer), historique', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const api = `/api/missions/${missionId}/application`;
    await page.goto(`/missions/${missionId}/conception`);
    await expect(page.getByTestId('app-run')).toBeVisible({ timeout: 30_000 });
    await expectNoSeriousViolations(page);

    // Proposition : un modèle cohérent, entièrement en hypothèse.
    await page.getByTestId('app-run').click();
    await expect(page.getByTestId('app-tree')).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId('app-coherent')).toBeVisible();
    const proposed = (await (await page.request.get(api)).json()) as ApplicationDto;
    const elements = Object.values(proposed.model.elements);
    expect(elements.length).toBeGreaterThanOrEqual(80);
    for (const element of elements) expect(element.status.value).toBe('hypothesis');
    const firstVersion = proposed.headVersion;

    // Confirmer un élément.
    const role = page.getByTestId('app-tree-item').first();
    await role.click();
    await expect(page.getByTestId('app-detail-origin')).toBeVisible();
    await page.getByTestId('app-confirm').click();
    await expect(page.getByTestId('app-element-detail')).toHaveAttribute(
      'data-status',
      'confirmed',
      { timeout: 15_000 },
    );

    // Rejeter une hypothèse : la boîte annonce la cascade avant toute décision.
    const rule = page
      .getByTestId('app-tree-item')
      .filter({ hasText: 'Écriture à contrôler' })
      .first();
    await rule.click();
    await page.getByTestId('app-reject').click();
    await expect(page.getByTestId('app-reject-dialog')).toBeVisible();
    await page.getByTestId('app-reject-confirm').click();
    await expect(page.getByTestId('app-reject-dialog')).toHaveCount(0, { timeout: 15_000 });
    await expect(
      page.getByTestId('app-tree-item').filter({ hasText: 'Écriture à contrôler' }),
    ).toHaveCount(0);

    // Dialogue : la proposition n'est pas appliquée avant « Appliquer ».
    const before = (await (await page.request.get(api)).json()) as ApplicationDto;
    await page
      .getByRole('textbox', { name: 'Votre demande' })
      .fill('Ajoute un champ « Date d’échéance » à l’objet « Pièce comptable » de type date.');
    await page.getByTestId('app-dialogue-send').click();
    await expect(page.getByTestId('app-proposal-diff')).toContainText('Modifié', {
      timeout: 30_000,
    });
    const unchanged = (await (await page.request.get(api)).json()) as ApplicationDto;
    expect(unchanged.headVersion).toBe(before.headVersion);
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await page.getByTestId('app-apply').click();
    await expect(page.getByTestId('app-proposal-applied')).toBeVisible({ timeout: 15_000 });
    const applied = (await (await page.request.get(api)).json()) as ApplicationDto;
    expect(applied.headVersion).toBeGreaterThan(before.headVersion);

    // Historique : retour à la première version, dans une nouvelle version.
    await page
      .getByTestId('app-history-list')
      .locator(`[data-version="${firstVersion}"]`)
      .getByTestId('app-rollback')
      .click();
    await page.getByTestId('app-rollback-confirm').click();
    await expect
      .poll(
        async () => ((await (await page.request.get(api)).json()) as ApplicationDto).headVersion,
      )
      .toBeGreaterThan(applied.headVersion);
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('mise en page : pas de défilement horizontal, détail visible, panneau sur téléphone', async ({
    browser,
  }) => {
    const shots = process.env['E2E_UI_SHOTS'];
    const noOverflow = (page: Page): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

    // Grand écran : le détail d'un élément lointain reste dans la zone visible.
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await desktop.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/conception`);
    await expect(page.getByTestId('app-tree')).toBeVisible({ timeout: 30_000 });
    expect(await noOverflow(page)).toBe(true);
    const items = page.getByTestId('app-tree-item');
    const count = await items.count();
    expect(count).toBeGreaterThan(40);
    const far = items.nth(count - 3);
    await far.scrollIntoViewIfNeeded();
    await far.click();
    await expect(page.getByTestId('app-element-detail')).toBeVisible();
    await expect(page.getByTestId('app-element-detail')).toBeInViewport();
    await expect(page.getByTestId('app-confirm')).toBeInViewport();
    await expect(page.getByTestId('app-correct')).toBeInViewport();
    await expect(page.getByTestId('app-reject')).toBeInViewport();
    expect(await noOverflow(page)).toBe(true);
    // Les onglets de mission restent dans leur conteneur et l'onglet actif est visible.
    const nav = page.getByRole('navigation', { name: 'Navigation de la mission' });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(nav.locator('[aria-current="page"]')).toBeInViewport({ ratio: 1 });
    if (shots) await page.screenshot({ path: `${shots}/conception-1440.png` });
    await expectNoSeriousViolations(page);
    await desktop.close();

    // Téléphone : le détail s'ouvre dans un panneau ; Échap le ferme, le focus revient.
    const phone = await browser.newContext({ viewport: { width: 375, height: 800 } });
    const small = await phone.newPage();
    await loginAnyState(small, ACCOUNTS.consultantA);
    await small.goto(`/missions/${missionId}/conception`);
    await expect(small.getByTestId('app-tree')).toBeVisible({ timeout: 30_000 });
    expect(await noOverflow(small)).toBe(true);
    const item = small.getByTestId('app-tree-item').nth(count - 3);
    await item.scrollIntoViewIfNeeded();
    await item.click();
    const panel = small.getByRole('dialog');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('app-element-detail')).toBeInViewport();
    await expect(panel.getByTestId('app-confirm')).toBeInViewport();
    expect(await noOverflow(small)).toBe(true);
    if (shots) await small.screenshot({ path: `${shots}/conception-375-panneau.png` });
    await expectNoSeriousViolations(small);
    await small.keyboard.press('Escape');
    await expect(small.getByRole('dialog')).toHaveCount(0);
    await expect(item).toBeFocused();
    await small.evaluate(() => window.scrollTo(0, 0));
    if (shots) await small.screenshot({ path: `${shots}/conception-375.png` });
    await phone.close();
  });

  test('liens d’évitement : le dialogue et l’historique sont à quelques tabulations', async ({
    browser,
  }) => {
    for (const width of [1440, 375]) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      await loginAnyState(page, ACCOUNTS.consultantA);
      await page.goto(`/missions/${missionId}/conception`);
      await expect(page.getByTestId('app-tree')).toBeVisible({ timeout: 30_000 });
      const cases = [
        { link: 'Aller au dialogue', heading: 'Modifier par le dialogue' },
        { link: 'Aller à l’historique', heading: /^Historique/ },
      ];
      for (const c of cases) {
        await page.evaluate(() => {
          window.scrollTo(0, 0);
          (document.activeElement as HTMLElement | null)?.blur();
        });
        const link = page.getByRole('link', { name: c.link });
        await expect(link).toBeVisible();
        let tabs = 0;
        while (tabs < 30 && !(await link.evaluate((el) => el === document.activeElement))) {
          await page.keyboard.press('Tab');
          tabs += 1;
        }
        expect(tabs).toBeLessThan(30);
        await page.keyboard.press('Enter');
        const heading = page.getByRole('heading', { name: c.heading });
        await expect(heading).toBeFocused();
        if (c.link === 'Aller au dialogue') {
          await page.keyboard.press('Tab');
          await expect(page.getByLabel('Votre demande')).toBeFocused();
        }
      }
      await expectNoSeriousViolations(page);
      await context.close();
    }
  });

  test('le validateur ne voit que l’avis de l’équipe', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    const res = await page.request.get(`/api/missions/${missionId}/application`);
    expect(res.status()).toBe(403);
    await context.close();
  });
});
