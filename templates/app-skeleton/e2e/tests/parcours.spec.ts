import { expect, test, type Page } from '@playwright/test';
import { expectNoBlockingA11yViolations } from '../../checks/axe';
import { clearMailbox, messagesFor } from './support/mailpit';
import { totpNow } from './support/totp';

// Le parcours est une seule histoire : chaque étape prépare la suivante (comptes, dossiers).
test.describe.configure({ mode: 'serial' });

const ADMIN = { email: 'admin@application.local', password: 'Motdepasse-de-dev-2026' };
const SUFFIX = Date.now().toString(36);
const CLIENT = {
  email: `cleo.${SUFFIX}@exemple.fr`,
  name: 'Cléo Cliente',
  password: 'Un-mot-de-passe-solide-2026',
};
const COLLAB = {
  email: `colin.${SUFFIX}@exemple.fr`,
  name: 'Colin Collaborateur',
  password: 'Un-mot-de-passe-solide-2026',
};

let adminSecret = '';
let caseAReference = '';
let caseAId = '';
let caseBId = '';

async function submitLogin(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/connexion');
  await page.getByLabel('Adresse électronique').fill(email);
  await page.getByLabel('Mot de passe').fill(password);
  await page.getByRole('button', { name: 'Se connecter' }).click();
}

/** Message d'erreur du formulaire (le conteneur d'annonces de Next.js a aussi le rôle alert). */
const errorMessage = (page: Page) => page.locator('p.message-error');

async function logout(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page).toHaveURL(/\/connexion$/);
}

async function loginAdmin(page: Page): Promise<void> {
  await submitLogin(page, ADMIN.email, ADMIN.password);
  await page.getByLabel('Code de vérification').fill(totpNow(adminSecret));
  await page.getByRole('button', { name: 'Valider le code' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tableau de bord' })).toBeVisible();
}

test('page de connexion accessible', async ({ page }) => {
  await page.goto('/connexion');
  await expect(page.getByRole('heading', { level: 1, name: 'Connexion' })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'connexion');
});

test('connexion interne : mot de passe, enrôlement du TOTP, puis code à chaque connexion', async ({
  page,
}) => {
  await clearMailbox();
  await submitLogin(page, ADMIN.email, ADMIN.password);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Activer la vérification en deux étapes' }),
  ).toBeVisible();
  adminSecret = (await page.getByTestId('totp-secret').innerText()).trim();
  expect(adminSecret).toMatch(/^[A-Z2-7]{32}$/);
  await expectNoBlockingA11yViolations(page, 'enrôlement du TOTP');

  // Un mauvais code est refusé avec un message annoncé.
  await page.getByLabel('Code de vérification').fill('000000');
  await page.getByRole('button', { name: 'Activer et se connecter' }).click();
  await expect(errorMessage(page)).toContainText('Code incorrect');

  await page.getByLabel('Code de vérification').fill(totpNow(adminSecret));
  await page.getByRole('button', { name: 'Activer et se connecter' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Tableau de bord' })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'tableau de bord (administrateur)');
  await logout(page);

  // Connexion suivante : le code est exigé, un faux code ramène au mot de passe.
  await submitLogin(page, ADMIN.email, ADMIN.password);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Vérification en deux étapes' }),
  ).toBeVisible();
  await page.getByLabel('Code de vérification').fill('000000');
  await page.getByRole('button', { name: 'Valider le code' }).click();
  await expect(errorMessage(page)).toContainText('Code incorrect');
  await expect(page.getByRole('heading', { level: 1, name: 'Connexion' })).toBeVisible();
  await loginAdmin(page);
});

test('administration : créer un client externe et un collaborateur, modifier ses rôles', async ({
  page,
}) => {
  await loginAdmin(page);
  await page.getByRole('link', { name: 'Utilisateurs' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Utilisateurs' })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'administration des utilisateurs');

  const form = page.getByRole('region', { name: 'Nouvel utilisateur' });
  await form.getByLabel('Adresse électronique').fill(CLIENT.email);
  await form.getByLabel('Nom affiché').fill(CLIENT.name);
  await form.getByLabel('Type de compte').selectOption({ label: 'Client externe' });
  await form.getByLabel('Mot de passe initial (12 caractères au moins)').fill(CLIENT.password);
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Utilisateur créé.' })).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(CLIENT.email) })).toContainText(
    'Client externe',
  );

  // Un mot de passe trop court est refusé avec un message.
  await form.getByLabel('Adresse électronique').fill(COLLAB.email);
  await form.getByLabel('Nom affiché').fill(COLLAB.name);
  await form.getByLabel('Type de compte').selectOption({ label: 'Collaborateur' });
  await form.getByLabel('Mot de passe initial (12 caractères au moins)').fill('court');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(errorMessage(page)).toContainText('au moins 12 caractères');
  await form.getByLabel('Mot de passe initial (12 caractères au moins)').fill(COLLAB.password);
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Utilisateur créé.' })).toBeVisible();

  // Modification : ajout du rôle Responsable.
  await page.getByRole('button', { name: `Modifier ${COLLAB.name}` }).click();
  const edit = page.getByRole('region', { name: "Modifier l'utilisateur" });
  await expectNoBlockingA11yViolations(page, 'modification d’un utilisateur');
  await edit.getByLabel('Responsable').check();
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Modifications enregistrées.' }),
  ).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(COLLAB.email) })).toContainText(
    'Collaborateur, Responsable',
  );

  // Le journal garde la trace.
  await page.getByRole('link', { name: 'Journal de traçabilité' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Journal de traçabilité' }),
  ).toBeVisible();
  await expect(page.getByRole('cell', { name: 'user.created' }).first()).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'journal de traçabilité');
});

test('dossiers : création, affectation du client, notification et courriel', async ({ page }) => {
  await clearMailbox();
  await loginAdmin(page);
  await page.getByRole('link', { name: 'Dossiers', exact: true }).click();
  const form = page.getByRole('region', { name: 'Nouveau dossier' });

  await form.getByLabel('Intitulé du dossier').fill('Dossier A du client');
  await form.getByRole('button', { name: 'Créer' }).click();
  const created = page.getByRole('status').filter({ hasText: /Dossier DOS-\d+ créé\./ });
  await expect(created).toBeVisible();
  caseAReference = /DOS-\d+/.exec(await created.innerText())?.[0] ?? '';
  await form.getByLabel('Intitulé du dossier').fill('Dossier B interne');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(page.getByRole('row', { name: /Dossier B interne/ })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'liste des dossiers');

  // Identifiant du dossier B (pour le test d'étanchéité).
  await page
    .getByRole('row', { name: /Dossier B interne/ })
    .getByRole('link')
    .click();
  await expect(page.getByRole('heading', { level: 1, name: /Dossier DOS-\d+/ })).toBeVisible();
  caseBId = page.url().split('/').pop() ?? '';

  await page.getByRole('link', { name: 'Dossiers', exact: true }).click();
  await page.getByRole('link', { name: `Ouvrir le dossier ${caseAReference}` }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: `Dossier ${caseAReference}` }),
  ).toBeVisible();
  caseAId = page.url().split('/').pop() ?? '';
  // Le registre porte la version de l'application qui traite le dossier.
  await expect(page.getByText("Version de l'application")).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: /^1\.0\.0$/ })).toBeVisible();

  const assign = page.getByRole('region', { name: 'Personnes affectées' });
  await assign
    .getByLabel('Affecter une personne')
    .selectOption({ label: `${CLIENT.name} (Client externe)` });
  await assign.getByRole('button', { name: 'Affecter' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Personne affectée.' })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'fiche d’un dossier (administrateur)');

  // Courriel dans Mailpit (le worker envoie toutes les 5 secondes).
  await expect
    .poll(async () => (await messagesFor(CLIENT.email)).map((m) => m.Subject), { timeout: 30_000 })
    .toContainEqual(`Dossier ${caseAReference} : affectation`);
  await logout(page);
});

test('connexion externe : mot de passe seul, accès limité à ses dossiers, notification', async ({
  page,
}) => {
  await submitLogin(page, CLIENT.email, CLIENT.password);
  // Pas de second facteur pour un client externe.
  await expect(page.getByRole('heading', { level: 1, name: 'Tableau de bord' })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'tableau de bord (client externe)');
  // Pas d'administration dans la navigation.
  await expect(page.getByRole('link', { name: 'Utilisateurs' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Journal de traçabilité' })).toHaveCount(0);

  await page.getByRole('link', { name: /^Notifications/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
  await expect(page.getByRole('cell', { name: /vous a été affecté/ })).toBeVisible();
  await expectNoBlockingA11yViolations(page, 'notifications');
  await page.getByRole('button', { name: 'Tout marquer comme lu' }).click();
  await expect(page.getByText('Non lue')).toHaveCount(0);

  await page.getByRole('link', { name: 'Dossiers', exact: true }).click();
  await expect(page.getByRole('row', { name: /Dossier A du client/ })).toBeVisible();
  await expect(page.getByRole('row', { name: /Dossier B interne/ })).toHaveCount(0);

  // Étanchéité : le dossier d'un autre est introuvable, pas « interdit ».
  const other = await page.request.get(`/api/cases/${caseBId}`);
  expect(other.status()).toBe(404);
  const admin = await page.request.get('/api/users');
  expect(admin.status()).toBe(403);
  await page.goto('/administration/utilisateurs');
  await expect(errorMessage(page)).toBeVisible();
});

test('dépôt d’un document par le client, notification et courriel à l’équipe', async ({ page }) => {
  await submitLogin(page, CLIENT.email, CLIENT.password);
  await clearMailbox();
  await page.goto(`/dossiers/${caseAId}`);
  await expect(
    page.getByRole('heading', { level: 1, name: `Dossier ${caseAReference}` }),
  ).toBeVisible();

  await page.getByLabel('Fichier (PDF, image, texte, Word ou Excel)').setInputFiles({
    name: 'bilan.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 bilan de test'),
  });
  await page.getByRole('button', { name: 'Déposer', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Document déposé.' })).toBeVisible();
  await expect(page.getByRole('row', { name: /bilan\.pdf/ })).toContainText('Cléo Cliente');
  await expectNoBlockingA11yViolations(page, 'fiche d’un dossier (client externe)');

  // Un type de fichier non accepté est refusé avec un message.
  await page.getByLabel('Fichier (PDF, image, texte, Word ou Excel)').setInputFiles({
    name: 'page.html',
    mimeType: 'text/html',
    buffer: Buffer.from('<p>x</p>'),
  });
  await page.getByRole('button', { name: 'Déposer', exact: true }).click();
  await expect(errorMessage(page)).toContainText('type de fichier');

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Télécharger bilan.pdf' }).click();
  expect((await downloadPromise).suggestedFilename()).toBe('bilan.pdf');

  // L'administrateur, affecté au dossier, est notifié et reçoit un courriel.
  await expect
    .poll(async () => (await messagesFor(ADMIN.email)).map((m) => m.Subject), { timeout: 30_000 })
    .toContainEqual(`Dossier ${caseAReference} : nouveau document`);
  await logout(page);

  await loginAdmin(page);
  await page.getByRole('link', { name: /^Notifications/ }).click();
  await expect(
    page.getByRole('cell', {
      name: new RegExp(`document a été déposé dans le dossier ${caseAReference}`),
    }),
  ).toBeVisible();
});

test('pages d’administration et de délégation sans violation d’accessibilité', async ({ page }) => {
  await loginAdmin(page);
  for (const [link, heading] of [
    ['Délégations', 'Délégations temporaires'],
    ['Conservation', 'Conservation et purge'],
    ['Mon compte', 'Mon compte'],
  ] as const) {
    await page.getByRole('link', { name: link }).click();
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await expectNoBlockingA11yViolations(page, heading);
  }
});

test('conservation : la purge d’un dossier exige sa référence et supprime ses documents', async ({
  page,
}) => {
  await loginAdmin(page);
  await page.getByRole('link', { name: 'Conservation' }).click();
  const purge = page.getByRole('region', { name: 'Purger un dossier' });
  const select = purge.getByLabel('Dossier', { exact: true });
  const option = select.locator('option', { hasText: 'Dossier B interne' });
  await expect(option).toBeAttached();
  const target = (await option.innerText()).trim();
  await select.selectOption({ label: target });
  await purge.getByLabel('Référence du dossier à purger').fill('DOS-9999');
  await purge.getByRole('button', { name: 'Purger définitivement' }).click();
  await expect(errorMessage(page)).toContainText('ne correspond pas');
  const reference = /DOS-\d+/.exec(target)?.[0] ?? '';
  await purge.getByLabel('Référence du dossier à purger').fill(reference);
  await purge.getByRole('button', { name: 'Purger définitivement' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: `Dossier ${reference} purgé` }),
  ).toBeVisible();
  const gone = await page.request.get(`/api/cases/${caseBId}`);
  expect(gone.status()).toBe(404);
});
