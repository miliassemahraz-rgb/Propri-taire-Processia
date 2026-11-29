import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION } from '@processia/test-fixtures';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

const SCREENSHOT = fileURLToPath(
  new URL('../../docs/wp/WP-23-validation-tobe.png', import.meta.url),
);
const EDITOR_NAME = 'Description du métier du client';
const MISSION_NAME = 'Validation du TO-BE E2E du pilote';

/**
 * Validation du TO-BE élément par élément (WP-23) : sur une mission dédiée dont les optimisations
 * du pilote sont confirmées et soumises (préparées par l'API), le validateur accepte C puis refuse
 * A (la boîte de confirmation annonce le refus de B et C avant toute décision), le consultant
 * propose une alternative à A, la soumet en manche 2, le validateur l'accepte puis clôt : le TO-BE
 * est recomposé. `E2E_SCREENSHOT=1` écrit la capture remise au PO.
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
  page.locator(`[data-testid="tobe-card"][data-code="${code}"]`);
const stateOf = (page: Page, code: string): Locator => card(page, code).getByTestId('tobe-state');

interface CardInfo {
  code: string;
  state: string;
  dependsOn: string[];
  dependents: string[];
}

async function readCards(page: Page): Promise<CardInfo[]> {
  return page.getByTestId('tobe-card').evaluateAll((nodes) =>
    nodes.map((n) => {
      const parse = (id: string): string[] =>
        (n.querySelector(`[data-testid="${id}"]`)?.textContent ?? '').match(/OPT-\d+/g) ?? [];
      return {
        code: n.getAttribute('data-code') ?? '',
        state: n.getAttribute('data-state') ?? '',
        dependsOn: parse('tobe-depends'),
        dependents: parse('tobe-dependents'),
      };
    }),
  );
}

test.describe('Validation du TO-BE', () => {
  test.setTimeout(300_000);

  let chain = { a: '', b: '', c: '' };
  let leaf = '';
  let alternative = '';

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

  test('préparation : TO-BE soumis au validateur (par l’API)', async ({ browser }) => {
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
    const submitted = await page.request.post(`${api}/submissions`, {
      headers,
      data: { kind: 'to_be' },
    });
    expect(submitted.status(), await submitted.text()).toBe(201);
    await client.close();
    await consultant.close();
  });

  test('critère 1 : le validateur accepte C puis refuse A : la boîte annonce B et C avant la décision', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('tobe-panel')).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole('heading', { level: 1, name: 'Validez les optimisations proposées' }),
    ).toBeVisible();

    // Les dépendances sont visibles avant toute décision.
    const cards = await readCards(page);
    expect(cards.length).toBeGreaterThanOrEqual(6);
    const c = cards.find((x) => x.dependsOn.length > 0 && x.dependents.length === 0);
    expect(c, 'la dernière optimisation de la chaîne').toBeDefined();
    const b = cards.find((x) => x.code === c?.dependsOn[0]);
    const a = cards.find((x) => x.code === b?.dependsOn[0]);
    expect(a, 'la racine de la chaîne').toBeDefined();
    chain = { a: a?.code ?? '', b: b?.code ?? '', c: c?.code ?? '' };
    expect(a?.dependents.sort()).toEqual([chain.b, chain.c].sort());
    for (const x of cards) expect(x.state).toBe('undecided');
    await expect(page.getByTestId('tobe-count-undecided')).toContainText(
      `${cards.length} à décider`,
    );
    await expect(page.getByTestId('tobe-close')).toBeDisabled();
    await expect(page.getByTestId('tobe-close-hint')).toContainText('décidez toutes');

    // Accepter C : acceptée sous réserve (ses dépendances ne sont pas encore décidées).
    await card(page, chain.c)
      .getByRole('button', { name: `Accepter ${chain.c}`, exact: true })
      .click();
    await expect(stateOf(page, chain.c)).toContainText(`Acceptée sous réserve de ${chain.b}`, {
      timeout: 15_000,
    });

    // Refuser A : la boîte de confirmation annonce le refus de B et C ; rien n'est décidé avant.
    await page
      .getByRole('textbox', { name: `Commentaire sur ${chain.a} (facultatif)` })
      .fill('Trop lourd à déployer cette année.');
    await card(page, chain.a)
      .getByRole('button', { name: `Refuser ${chain.a}`, exact: true })
      .click();
    const dialog = page.getByTestId('cascade-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByTestId('cascade-list').locator('li')).toHaveCount(2);
    await expect(dialog.getByTestId('cascade-list')).toContainText(chain.b);
    await expect(dialog.getByTestId('cascade-list')).toContainText(chain.c);
    await expect(dialog.getByTestId('cascade-list')).toContainText('Acceptée sous réserve');
    await expectNoSeriousViolations(page);
    const before = (await (
      await page.request.get(`/api/missions/${missionId}/submissions`)
    ).json()) as { id: string; kind: string }[];
    const submissionId = before.find((s) => s.kind === 'to_be')?.id ?? '';
    const preview = (await (
      await page.request.get(`/api/missions/${missionId}/submissions/${submissionId}/to-be`)
    ).json()) as { optimisations: { code: string; state: string }[] };
    expect(preview.optimisations.find((o) => o.code === chain.a)?.state).toBe('undecided');
    expect(preview.optimisations.find((o) => o.code === chain.b)?.state).toBe('undecided');

    await dialog.getByTestId('cascade-confirm').click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    await expect(stateOf(page, chain.a)).toHaveText('Refusée', { timeout: 15_000 });
    for (const code of [chain.b, chain.c]) {
      await expect(stateOf(page, code)).toHaveText(`Refusée en cascade (dépend de ${chain.a})`);
      await expect(card(page, code)).toHaveAttribute('data-state', 'rejected');
    }
    await expect(card(page, chain.a).getByTestId('tobe-decision')).toContainText(
      'Trop lourd à déployer cette année.',
    );

    // Les décisions en base : B et C refusées en cascade depuis A.
    const after = (await (
      await page.request.get(`/api/missions/${missionId}/submissions/${submissionId}/to-be`)
    ).json()) as {
      optimisations: {
        code: string;
        decision: { value: string; cause: string; cascadeFrom: { code: string } | null } | null;
      }[];
    };
    for (const code of [chain.b, chain.c]) {
      expect(after.optimisations.find((o) => o.code === code)?.decision).toMatchObject({
        value: 'rejected',
        cause: 'cascade',
        cascadeFrom: { code: chain.a },
      });
    }
    await expectNoSeriousViolations(page);
    if (process.env['E2E_SCREENSHOT']) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: SCREENSHOT, fullPage: true });
    }
    await context.close();
  });

  test('critère 4 : refuser une optimisation sans dépendante ne touche à rien d’autre', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('tobe-panel')).toBeVisible({ timeout: 30_000 });
    const before = await readCards(page);
    const free = before.find(
      (x) => x.state === 'undecided' && x.dependsOn.length === 0 && x.dependents.length === 0,
    );
    expect(free, 'une optimisation indépendante à décider').toBeDefined();
    leaf = free?.code ?? '';
    await card(page, leaf)
      .getByRole('button', { name: `Refuser ${leaf}`, exact: true })
      .click();
    // Pas de boîte de cascade : le refus est direct.
    await expect(stateOf(page, leaf)).toHaveText('Refusée', { timeout: 15_000 });
    await expect(page.getByTestId('cascade-dialog')).toHaveCount(0);
    const after = await readCards(page);
    for (const x of before) {
      if (x.code === leaf) continue;
      expect(after.find((y) => y.code === x.code)?.state, x.code).toBe(x.state);
    }
    // La clôture reste impossible tant qu'il reste des optimisations à décider.
    await expect(page.getByTestId('tobe-close')).toBeDisabled();
    await context.close();
  });

  test('critère 2 : le consultant propose une alternative à A, la confirme et la soumet en manche 2', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('tobe-panel')).toBeVisible({ timeout: 30_000 });
    // L'équipe lit les décisions ; l'alternative ne se propose qu'après un refus direct.
    await expect(stateOf(page, chain.a)).toHaveText('Refusée');
    await expect(card(page, chain.a).getByTestId('tobe-alternative')).toBeVisible();
    await expect(card(page, chain.b).getByTestId('tobe-alternative')).toHaveCount(0);
    await expect(card(page, chain.c).getByTestId('tobe-alternative')).toHaveCount(0);
    await expect(page.getByTestId('tobe-accept')).toHaveCount(0);
    await expectNoSeriousViolations(page);

    await card(page, chain.a)
      .getByRole('button', { name: `Proposer une alternative à ${chain.a}`, exact: true })
      .click();
    await expect(page.getByText(/Alternative OPT-\d+ proposée/)).toBeVisible({ timeout: 60_000 });
    await expect(card(page, chain.a).getByTestId('tobe-alternative')).toHaveCount(0, {
      timeout: 15_000,
    });

    // Page TO-BE (préparation) : l'alternative est une hypothèse à confirmer, le refus est signalé.
    await page.goto(`/missions/${missionId}/to-be`);
    const alternativeCard = page
      .locator('[data-testid="optimisation-card"]')
      .filter({ has: page.getByTestId('optimisation-alternative-of') });
    await expect(alternativeCard).toHaveCount(1, { timeout: 30_000 });
    alternative = (await alternativeCard.getAttribute('data-code')) ?? '';
    await expect(alternativeCard.getByTestId('optimisation-alternative-of')).toContainText(
      `Alternative à ${chain.a}`,
    );
    await expect(alternativeCard).toHaveAttribute('data-status', 'hypothesis');
    await expect(
      page
        .locator(`[data-testid="optimisation-card"][data-code="${chain.a}"]`)
        .getByTestId('optimisation-validator-decision'),
    ).toContainText('Refusée par le validateur');
    await alternativeCard.getByTestId('optimisation-confirm').click();
    await expect(alternativeCard).toHaveAttribute('data-status', 'confirmed', { timeout: 15_000 });
    // Les optimisations refusées par le validateur ne bloquent pas la nouvelle manche.
    await expect(page.getByTestId('optimisation-issues')).toHaveCount(0);
    await expectNoSeriousViolations(page);

    await page.getByTestId('submit-to_be').click();
    const dialog = page.getByTestId('submit-dialog');
    await expect(dialog).toContainText('optimisations confirmées seront soumises', {
      timeout: 15_000,
    });
    await dialog.getByRole('button', { name: /^Soumettre la version/ }).click();
    await expect(page).toHaveURL(new RegExp(`/missions/${missionId}/validation$`), {
      timeout: 30_000,
    });
    const submissions = (await (
      await page.request.get(`/api/missions/${missionId}/submissions`)
    ).json()) as { kind: string; status: string; round: number }[];
    expect(
      submissions
        .filter((s) => s.kind === 'to_be')
        .map((s) => `${s.round}:${s.status}`)
        .sort(),
    ).toEqual(['1:superseded', '2:submitted']);
    await context.close();
  });

  test('critère 2 : le validateur accepte l’alternative en manche 2, décide le reste et clôt', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 2800 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.validator);
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('submission-title')).toContainText('n°2', { timeout: 30_000 });
    await expect(page.getByTestId('tobe-panel')).toBeVisible();
    // Les décisions de la manche 1 sont conservées ; seule l'alternative est à décider.
    await expect(stateOf(page, chain.a)).toHaveText('Refusée');
    await expect(card(page, chain.a).getByTestId('tobe-alternatives')).toContainText(alternative);
    await expect(stateOf(page, alternative)).toHaveText('À décider');
    await expect(card(page, alternative)).toContainText(`Alternative à ${chain.a}`);

    await card(page, alternative)
      .getByRole('button', { name: `Accepter ${alternative}`, exact: true })
      .click();
    await expect(stateOf(page, alternative)).toHaveText('Acceptée', { timeout: 15_000 });
    await expect(card(page, alternative).getByTestId('tobe-decision')).toContainText('manche 2');

    // Il décide ce qui reste (acceptation, en commençant par les dépendances).
    const undecided = page.locator('[data-testid="tobe-card"][data-state="undecided"]');
    for (let guard = 0; guard < 20 && (await undecided.count()) > 0; guard += 1) {
      const count = await undecided.count();
      await undecided.first().getByTestId('tobe-accept').click();
      await expect(undecided).toHaveCount(count - 1, { timeout: 15_000 });
    }
    await expect(page.getByTestId('tobe-count-undecided')).toContainText('0 à décider');
    await expect(page.getByTestId('tobe-close')).toBeEnabled();
    await expectNoSeriousViolations(page);

    await page.getByTestId('tobe-close').click();
    const dialog = page.getByTestId('tobe-close-dialog');
    await expect(dialog).toContainText('seules optimisations acceptées');
    await expectNoSeriousViolations(page);
    await dialog.getByRole('textbox').fill('Merci, le TO-BE nous convient.');
    await dialog.getByTestId('tobe-close-confirm').click();
    const banner = page.getByTestId('tobe-closed-banner');
    await expect(banner).toBeVisible({ timeout: 30_000 });
    await expect(banner).toContainText('Le TO-BE recomposé est la version');
    await expect(page.getByTestId('tobe-accept')).toHaveCount(0);
    await expect(page.getByTestId('tobe-refuse')).toHaveCount(0);
    await expect(page.getByTestId('tobe-close')).toHaveCount(0);
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('critère 3 : le TO-BE recomposé ne contient que les optimisations acceptées ; son BPMN est lisible', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1400 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    const api = `/api/missions/${missionId}`;
    const submissions = (await (await page.request.get(`${api}/submissions`)).json()) as {
      id: string;
      kind: string;
      status: string;
      round: number;
    }[];
    const closed = submissions.find((s) => s.kind === 'to_be' && s.status === 'closed');
    expect(closed?.round).toBe(2);
    const review = (await (
      await page.request.get(`${api}/submissions/${closed?.id}/to-be`)
    ).json()) as {
      compositionVersion: number;
      optimisations: { code: string; state: string }[];
    };
    const version = review.compositionVersion;
    expect(version).toBeGreaterThan(0);
    const states = new Map(review.optimisations.map((o) => [o.code, o.state]));
    for (const code of [chain.a, chain.b, chain.c, leaf]) expect(states.get(code)).toBe('rejected');
    expect(states.get(alternative)).toBe('accepted');

    const model = (await (await page.request.get(`${api}/model`)).json()) as {
      version: number;
      model: {
        version: number;
        elements: Record<
          string,
          { kind: string; code: string; decision?: { value: string }; label: string }
        >;
      };
    };
    expect(model.model.version).toBe(version);
    const optimisations = Object.values(model.model.elements).filter(
      (e) => e.kind === 'optimisation',
    );
    for (const o of optimisations) {
      expect(o.decision?.value, o.code).toBe(
        states.get(o.code) === 'accepted' ? 'accepted' : 'rejected',
      );
    }
    expect(Object.values(model.model.elements).map((e) => e.label)).toContain('Alerte de suivi');

    // BPMN du TO-BE : lisible par version.
    const bpmn = await page.request.get(`${api}/bpmn/L0?version=${version}`);
    expect(bpmn.status(), await bpmn.text()).toBe(200);
    const dto = (await bpmn.json()) as { version: number; xml: string };
    expect(dto.version).toBe(version);
    expect(dto.xml).toContain('definitions');

    // La page du consultant reflète la clôture.
    await page.goto(`/missions/${missionId}/validation`);
    await expect(page.getByTestId('tobe-closed-banner')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('tobe-alternative')).toHaveCount(0);
    await expectNoSeriousViolations(page);
    await context.close();
  });
});
