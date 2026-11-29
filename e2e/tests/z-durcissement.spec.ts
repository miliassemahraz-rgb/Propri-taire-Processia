import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { PILOT_DESCRIPTION } from '@processia/test-fixtures';
import { ACCOUNTS, expectNoSeriousViolations, loginAnyState } from './support.js';

/**
 * Durcissement (WP-25) : en-têtes de sécurité et CSP sans violation, axe-core sur **toutes** les
 * pages de l'application (la liste est lue dans `apps/web/src/app`, donc une page nouvelle est
 * couverte sans modifier ce fichier), ordre de tabulation et focus visible, annonces ARIA des
 * progressions, conservation et purge d'une mission par l'administrateur.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(300_000);

const appDir = fileURLToPath(new URL('../../apps/web/src/app', import.meta.url));
const MISSION_NAME = 'Durcissement E2E';
const EDITOR_NAME = 'Description du métier du client';

let missionId = '';

/** Routes déduites des fichiers `page.tsx` : groupes `(x)` retirés, paramètres remplacés. */
function appRoutes(): string[] {
  const files = readdirSync(appDir, { recursive: true, encoding: 'utf8' }).filter((file) =>
    /(^|[\\/])page\.tsx$/.test(file),
  );
  return files
    .map((file) => {
      const segments = file
        .split(/[\\/]/)
        .slice(0, -1)
        .filter((segment) => !/^\(.*\)$/.test(segment))
        .map((segment) =>
          segment === '[missionId]' ? missionId : segment === '[token]' ? 'jeton-inconnu' : segment,
        );
      return `/${segments.join('/')}`;
    })
    .sort();
}

const AUTH_ROUTES = new Set(['/connexion', '/connexion/verification', '/connexion/enrolement']);
const isPublic = (route: string): boolean =>
  AUTH_ROUTES.has(route) || route.startsWith('/invitations/');

async function csrf(page: Page): Promise<Record<string, string>> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrfToken: string };
  return { 'x-csrf-token': me.csrfToken };
}

/** Enregistre les violations de CSP survenues dans la page. */
async function watchCsp(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const w = window as unknown as { __csp: string[] };
    w.__csp = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      w.__csp.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
}

async function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
}

async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => undefined);
}

test.describe('Durcissement : sécurité, accessibilité, conservation', () => {
  test('mission dédiée avec les trois rôles', async ({ browser }) => {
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
    const roles = [
      [ACCOUNTS.consultantA, 'consultant'],
      [ACCOUNTS.validator, 'validator'],
    ] as const;
    for (const [email, missionRole] of roles) {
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

  test('critère : en-têtes de sécurité du web et de l’API, aucune violation de CSP', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await watchCsp(context);
    const page = await context.newPage();

    const response = await page.goto('/connexion');
    const headers = response?.headers() ?? {};
    const csp = headers['content-security-policy'] ?? '';
    expect(csp).toMatch(/script-src 'self' 'nonce-[\w+/=-]+' 'strict-dynamic'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['permissions-policy']).toContain('camera=()');
    // Un nonce différent à chaque requête.
    const again = await page.goto('/connexion');
    const second = again?.headers()['content-security-policy'] ?? '';
    expect(second).not.toBe(csp);

    // L'API pose ses propres en-têtes (helmet) et ne se signale pas.
    const api = await page.request.get('/api/health');
    const apiHeaders = api.headers();
    expect(apiHeaders['content-security-policy']).toContain("default-src 'none'");
    expect(apiHeaders['x-content-type-options']).toBe('nosniff');
    expect(apiHeaders['x-powered-by']).toBeUndefined();

    // Les scripts de la page s'exécutent malgré la CSP : le formulaire est interactif.
    await expect(page.getByLabel('Adresse de courriel')).toBeVisible();
    expect(await cspViolations(page)).toEqual([]);
    await context.close();
  });

  for (const [label, email] of [
    ['administrateur', ACCOUNTS.admin],
    ['consultant', ACCOUNTS.consultantA],
    ['validateur', ACCOUNTS.validator],
  ] as const) {
    test(`critère 3 : axe-core sur toutes les pages, ${label} (focus, tabulation, CSP)`, async ({
      browser,
    }) => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      await watchCsp(context);
      const page = await context.newPage();
      await loginAnyState(page, email);
      const violations: string[] = [];
      for (const route of appRoutes().filter((candidate) => !isPublic(candidate))) {
        await page.goto(route);
        await settle(page);
        await expect(page.locator('main')).toBeVisible();
        await expectNoSeriousViolations(page);
        // Aucun tabindex positif : l'ordre de tabulation suit l'ordre du document (RGAA 12.8).
        expect(
          await page.locator('[tabindex]:not([tabindex="0"]):not([tabindex="-1"])').count(),
          `tabindex positif sur ${route}`,
        ).toBe(0);
        violations.push(...(await cspViolations(page)).map((item) => `${route} : ${item}`));
      }
      expect(violations).toEqual([]);
      await context.close();
    });
  }

  test('critère 3 : axe-core sur les pages publiques (connexion, double authentification, invitation)', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await watchCsp(context);
    const page = await context.newPage();
    for (const route of appRoutes().filter(isPublic)) {
      await page.goto(route);
      await settle(page);
      await expect(page.locator('main')).toBeVisible();
      await expectNoSeriousViolations(page);
      expect(await cspViolations(page), route).toEqual([]);
    }
    await context.close();
  });

  test('clavier : lien d’évitement en premier, focus toujours visible', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.admin);
    await page.goto('/administration/conservation');
    await settle(page);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Aller au contenu principal' });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('contenu');

    // Depuis le début de la page : chaque élément atteint au clavier a un indicateur de focus (contour ou ombre) visible.
    await page.reload();
    await settle(page);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const seen = new Set<string>();
    for (let step = 0; step < 30; step += 1) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => {
        const element = document.activeElement as HTMLElement | null;
        if (element === null || element === document.body) return null;
        const style = getComputedStyle(element);
        const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
        const shadow = style.boxShadow !== 'none';
        const label = `${element.tagName}:${element.textContent?.trim().slice(0, 30) ?? ''}`;
        return { label, visible: outline || shadow };
      });
      if (info === null) break;
      expect(info.visible, `focus invisible sur ${info.label}`).toBe(true);
      if (seen.has(info.label)) break;
      seen.add(info.label);
    }
    expect(seen.size).toBeGreaterThan(5);
    await context.close();
  });

  test('annonces ARIA : progression de l’analyse et état de la coédition', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.consultantA);
    await page.goto(`/missions/${missionId}/analyse`);
    await settle(page);
    // L'état de la coédition et la version du modèle sont des régions « status » (annonces polies).
    await expect(page.getByRole('status').filter({ hasText: /Coédition/ })).toBeVisible();
    await expect(page.getByTestId('model-version')).toHaveAttribute('role', 'status');

    const editor = page.getByRole('textbox', { name: EDITOR_NAME });
    await editor.click();
    await editor.evaluate((node, value) => {
      const data = new DataTransfer();
      data.setData('text/plain', value);
      node.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, PILOT_DESCRIPTION);
    await page.getByRole('button', { name: 'Analyser', exact: true }).click();

    // La jauge porte sa région d'annonce, remplie à chaque palier (0, 25, 50, 75, 100 %).
    const announcer = page.getByTestId('analysis-progress').locator('[role="status"][aria-live]');
    await expect(announcer.first()).toContainText('Progression de l’analyse', { timeout: 30_000 });
    await expect(page.getByText('Analyse terminée')).toBeVisible({ timeout: 90_000 });
    await expect(page.getByTestId('model-version')).toContainText('1');
    await context.close();
  });

  test('critère 2 : l’administrateur purge la mission, plus rien ne reste', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await loginAnyState(page, ACCOUNTS.admin);
    await page.goto('/administration/conservation');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Conservation des données' }),
    ).toBeVisible();
    const row = page.getByRole('row').filter({ hasText: MISSION_NAME });
    await expect(row).toBeVisible();
    await expectNoSeriousViolations(page);

    await row.getByRole('button', { name: `Purger la mission ${MISSION_NAME}` }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expectNoSeriousViolations(page);
    const confirm = dialog.getByRole('button', { name: 'Purger définitivement' });
    await expect(confirm).toBeDisabled();
    // Le nom doit être retapé : un nom approchant ne suffit pas.
    await dialog
      .getByLabel('Pour confirmer, saisissez le nom exact de la mission')
      .fill('Durcissement');
    await expect(confirm).toBeDisabled();
    await dialog
      .getByLabel('Pour confirmer, saisissez le nom exact de la mission')
      .fill(MISSION_NAME);
    await expect(confirm).toBeEnabled();
    await confirm.click();

    await expect(page.getByText(`La mission ${MISSION_NAME} est purgée`)).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: MISSION_NAME })).toHaveCount(0);
    const gone = await page.request.get(`/api/missions/${missionId}`);
    expect(gone.status()).toBe(404);
    await expectNoSeriousViolations(page);

    // Un consultant ne voit ni la page ni les routes de purge.
    const other = await browser.newContext();
    const consultantPage = await other.newPage();
    await loginAnyState(consultantPage, ACCOUNTS.consultantA);
    expect((await consultantPage.request.get('/api/admin/retention')).status()).toBe(403);
    await other.close();
    await context.close();
  });
});
