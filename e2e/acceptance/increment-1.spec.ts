import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  PILOT_ANSWER_ENVIRONMENT,
  PILOT_ANSWER_IMPUTATION,
  PILOT_ANSWER_SAISIE,
  PILOT_CONTRADICTORY_DOCUMENT,
  PILOT_DESCRIPTION,
  PILOT_QUESTION_ENVIRONMENT,
  pilotDeliverablesChangeSet,
} from '@processia/test-fixtures';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import { ACCOUNTS, invitationLinkFor, loginAndEnroll } from '../tests/support.js';
import {
  BUDGET_MS,
  EDITOR_NAME,
  LIVE,
  PASSWORD,
  RESULT_FILE,
  Sessions,
  csrf,
  freshState,
  loadState,
  minutes,
  paste,
  saveState,
  screen,
  type AcceptanceState,
} from './helpers.js';

/**
 * Acceptation de l'incrément 1 (WP-26, critère 11.2 du CDC) : de la création du client à l'export
 * BPMN, à partir de la description du pilote (CDC 8), avec deux consultants qui coéditent, un
 * validateur de test qui valide l'AS-IS puis accepte et refuse des optimisations (cascade
 * comprise). Fournisseur IA factice par défaut ; `pnpm acceptance:live` rejoue le même scénario
 * avec le fournisseur réel (voir `live.mjs`).
 *
 * Chaque écran du parcours passe axe-core (aucune violation `serious` ou `critical`) et la CSP de
 * production (le web des E2E est `next start`). Les écritures en volume (décisions sur 45
 * processus, constats, données du consultant) passent par l'API, comme dans les E2E des lots ;
 * chaque étape du scénario a au moins une action et une vérification dans l'interface.
 *
 * Reprise d'une exécution interrompue (développement) : `ACCEPTANCE_START=<n>` saute les étapes
 * avant n et recharge l'état de `e2e/acceptance-results/acceptance-state.json`.
 */
test.describe.configure({ mode: 'serial' });

const START = Number(process.env['ACCEPTANCE_START'] ?? '1');
const FAKE = !LIVE;
const INSTRUCTION = 'ajoute une validation par le chef de mission après la révision';
const VALIDATION = 'Validation par le chef de mission';
const CONTROL = 'Contrôle des écritures';
const REFUSAL_COMMENT = 'Trop lourd à déployer cette année.';
const REPORT_PARTS = ['1. Analyse', '2. AS-IS', '3. Diagnostic', '4. TO-BE', '5. Gains estimés'];

const state: AcceptanceState = (START > 1 ? loadState() : null) ?? freshState();
const started = Date.now();
let sessions: Sessions;

/** Mesure la durée d'une étape et sauvegarde l'état (reprise possible). */
async function step(number: number, name: string, body: () => Promise<void>): Promise<void> {
  test.skip(number < START, `Étape ${number} sautée (ACCEPTANCE_START=${START}).`);
  const begin = Date.now();
  try {
    await body();
  } finally {
    state.durations[`${number}. ${name}`] = Math.round((Date.now() - begin) / 1000);
    saveState(state);
  }
}

const api = (): string => `/api/missions/${state.missionId}`;

interface ModelElement {
  id: string;
  kind: string;
  code: string;
  label: string;
  level?: string;
  parentId?: string;
  status: { value: string };
}

async function readModel(
  page: Page,
): Promise<{ version: number; elements: Record<string, ModelElement> }> {
  const body = (await (await page.request.get(`${api()}/model`)).json()) as {
    version: number;
    model: { elements: Record<string, ModelElement> };
  };
  return { version: body.version, elements: body.model.elements };
}

async function openAnalysis(page: Page): Promise<void> {
  await page.goto(`/missions/${state.missionId}/analyse`);
  await expect(page.getByText('Coédition active')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('textbox', { name: EDITOR_NAME })).toBeVisible();
}

/** Télécharge le fichier déclenché par `action` et le lit. */
async function download(
  page: Page,
  action: () => Promise<void>,
): Promise<{ filename: string; bytes: Buffer }> {
  const [event] = await Promise.all([page.waitForEvent('download'), action()]);
  return { filename: event.suggestedFilename(), bytes: readFileSync(await event.path()) };
}

const hypothesisCard = (page: Page, label: string): Locator =>
  page.getByTestId('hypothesis-card').filter({ hasText: label });
const tobeCard = (page: Page, code: string): Locator =>
  page.locator(`[data-testid="tobe-card"][data-code="${code}"]`);
const tobeState = (page: Page, code: string): Locator =>
  tobeCard(page, code).getByTestId('tobe-state');

test.describe('Acceptation de l’incrément 1 (CDC 11.2)', () => {
  test.setTimeout(600_000);

  test.beforeAll(async ({ browser }) => {
    sessions = new Sessions(browser, () => state, ACCOUNTS.admin);
    if (START <= 1) saveState(state);
  });

  test.afterAll(async () => {
    await sessions.closeAll();
  });

  // ------------------------------------------------------------------ 1. Administration
  test('1. L’administrateur crée le client, le fournisseur IA et les comptes ; le responsable crée la mission et affecte l’équipe', async () => {
    await step(1, 'Administration, comptes, mission', async () => {
      const admin = await sessions.page('admin');

      // Client (interface d'administration).
      await admin.goto('/administration/clients');
      await expect(admin.getByRole('heading', { level: 1, name: 'Clients' })).toBeVisible();
      await admin.getByLabel('Nom du client').fill(state.clientName);
      await admin.getByRole('button', { name: 'Créer le client' }).click();
      await expect(admin.getByRole('cell', { name: state.clientName })).toBeVisible();
      await screen(admin, state, 'administration/clients');

      // Fournisseur IA du client : factice par défaut ; réel avec `pnpm acceptance:live`.
      await admin.goto('/administration/ia');
      await expect(admin.getByRole('heading', { level: 1, name: 'Fournisseur IA' })).toBeVisible();
      // Les listes déroulantes affichent leur valeur courante : client, puis fournisseur.
      const selects = admin.getByRole('main').getByRole('button');
      await selects.first().click();
      await admin.getByRole('option', { name: state.clientName }).click();
      await expect(admin.getByText('Aucune configuration enregistrée')).toBeVisible();
      if (LIVE) {
        const key = process.env['ANTHROPIC_API_KEY'] ?? '';
        const model = process.env['ACCEPTANCE_AI_MODEL'] ?? '';
        expect(key, 'ANTHROPIC_API_KEY').not.toBe('');
        expect(model, 'ACCEPTANCE_AI_MODEL').not.toBe('');
        await selects.nth(1).click();
        await admin.getByRole('option', { name: 'Anthropic' }).click();
        await admin.getByLabel('Clé d’API').fill(key);
        await admin.getByLabel('Modèle par défaut').fill(model);
        await admin
          .getByLabel('J’ai lu la politique de données et je l’accepte au nom du cabinet.')
          .check();
      } else {
        await selects.nth(1).click();
        await admin.getByRole('option', { name: 'IA simulée (factice)' }).click();
      }
      await admin.getByRole('button', { name: 'Enregistrer la configuration' }).click();
      await expect(admin.getByText('Configuration enregistrée.')).toBeVisible();
      await screen(admin, state, 'administration/ia');

      // Comptes : une invitation par personne.
      await admin.goto('/administration/utilisateurs');
      for (const who of ['manager', 'A', 'B', 'V'] as const) {
        const person = state.people[who];
        await admin.getByLabel('Adresse de courriel').fill(person.email);
        await admin.getByRole('button', { name: 'Rôle global' }).click();
        await admin.getByRole('option', { name: person.role, exact: true }).click();
        await admin.getByRole('button', { name: 'Envoyer l’invitation' }).click();
        await expect(admin.getByText(`Invitation envoyée à ${person.email}.`)).toBeVisible();
      }
      await screen(admin, state, 'administration/utilisateurs');

      // Chaque personne crée son compte, puis passe la double authentification (enrôlement TOTP).
      for (const who of ['manager', 'A', 'B', 'V'] as const) {
        const person = state.people[who];
        const link = await invitationLinkFor(person.email);
        const { context, page } = await sessions.fresh();
        await page.goto(link);
        await expect(
          page.getByRole('heading', { level: 1, name: 'Bienvenue sur Processia' }),
        ).toBeVisible();
        if (who === 'manager') await screen(page, state, 'invitation');
        await page.getByLabel('Nom affiché').fill(person.name);
        await page.getByLabel('Mot de passe').fill(PASSWORD);
        await page.getByRole('button', { name: 'Créer mon compte' }).click();
        await expect(page.getByRole('heading', { name: 'Compte créé' })).toBeVisible();
        const { recoveryCodes } = await loginAndEnroll(page, person.email, PASSWORD);
        expect(recoveryCodes.length).toBe(10);
        if (who === 'manager') await screen(page, state, 'missions');
        sessions.adopt(who, context, page);
      }

      // Le responsable crée la mission et affecte A, B et V.
      const manager = await sessions.page('manager');
      await manager.getByRole('button', { name: 'Nouvelle mission' }).click();
      const dialog = manager.getByRole('dialog', { name: 'Nouvelle mission' });
      await expect(dialog).toBeVisible();
      await screen(manager, state, 'missions/nouvelle-mission');
      await dialog.getByRole('button', { name: /Client/ }).click();
      await manager.getByRole('option', { name: state.clientName }).click();
      await dialog.getByLabel('Nom de la mission').fill(state.missionName);
      await dialog.getByRole('button', { name: 'Créer la mission' }).click();
      await expect(manager).toHaveURL(/\/missions\/[0-9a-f-]{36}$/);
      state.missionId = manager.url().split('/').pop() ?? '';
      await expect(
        manager.locator('.mission-name').filter({ hasText: state.missionName }),
      ).toBeVisible();
      if (FAKE) await expect(manager.getByText('IA simulée', { exact: true })).toBeVisible();
      await screen(manager, state, 'mission/tableau-de-bord');

      await manager.getByRole('link', { name: 'Équipe' }).click();
      await expect(
        manager.getByRole('heading', { level: 1, name: 'Équipe de la mission' }),
      ).toBeVisible();
      const assign = async (who: 'A' | 'B' | 'V', role: string): Promise<void> => {
        const person = state.people[who];
        await manager.getByRole('button', { name: /Utilisateur/ }).click();
        await manager.getByRole('option', { name: new RegExp(person.email) }).click();
        await manager
          .getByRole('button', { name: /Rôle dans la mission/ })
          .first()
          .click();
        await manager.getByRole('option', { name: role, exact: true }).click();
        await manager.getByRole('button', { name: 'Affecter', exact: true }).click();
        await expect(
          manager.getByRole('cell', { name: new RegExp(person.email) }).first(),
        ).toBeVisible();
      };
      await assign('A', 'Consultant');
      await assign('B', 'Consultant');
      await assign('V', 'Validateur');
      const table = manager.getByRole('table', { name: 'Membres de la mission' });
      await expect(table.getByRole('row')).toHaveCount(5);
      await screen(manager, state, 'mission/equipe');

      // Les consultants et le validateur voient la mission dans leur liste.
      for (const who of ['A', 'B', 'V'] as const) {
        const page = await sessions.page(who);
        await page.goto('/missions');
        await expect(page.getByRole('link', { name: state.missionName })).toBeVisible();
      }
    });
  });

  // ------------------------------------------------------------------ 2. Coédition et analyse
  test('2. A et B coéditent la description du pilote ; A dépose un document et lance l’analyse ; B voit la version', async () => {
    await step(2, 'Coédition et analyse', async () => {
      const pageA = await sessions.page('A');
      const pageB = await sessions.page('B');
      await openAnalysis(pageA);
      await openAnalysis(pageB);

      // Présence mutuelle (le responsable, resté sur sa mission, est aussi connecté).
      const peopleA = pageA.getByRole('list', { name: 'Personnes connectées à cette mission' });
      const peopleB = pageB.getByRole('list', { name: 'Personnes connectées à cette mission' });
      await expect(peopleA).toContainText(`${state.people.A.name} (vous)`, { timeout: 15_000 });
      await expect(peopleA).toContainText(`${state.people.B.name}, connecté(e)`, {
        timeout: 15_000,
      });
      await expect(peopleB).toContainText(`${state.people.B.name} (vous)`);
      await expect(peopleB).toContainText(`${state.people.A.name}, connecté(e)`, {
        timeout: 15_000,
      });
      await screen(pageA, state, 'mission/analyse (coédition)');
      await screen(pageB, state, 'mission/analyse (second consultant)');

      // A colle la description sauf son dernier paragraphe ; B la voit arriver.
      const paragraphs = PILOT_DESCRIPTION.split('\n\n');
      const last = paragraphs.pop() ?? '';
      await paste(pageA, paragraphs.join('\n\n'));
      const editorA = pageA.getByRole('textbox', { name: EDITOR_NAME });
      const editorB = pageB.getByRole('textbox', { name: EDITOR_NAME });
      await expect(editorB).toContainText('Notes du consultant', { timeout: 5_000 });

      // En même temps, en fin de texte : A colle le dernier paragraphe, B ajoute une précision.
      // (Les ajouts restent en queue : ils ne déplacent pas les morceaux lus par l'extraction.)
      //
      // Chaque curseur est placé avant la course, sur le texte stable et identique chez A et B, et
      // B écrit sa précision dans un paragraphe à lui (Entrée, puis la phrase). Sans cela, la course
      // dépend de l'ordre d'arrivée des frappes (échec intermittent en CI, « …complète. Préci ») :
      // « Ctrl+Fin » vise la fin du document, qui bouge avec l'édition de l'autre ; or une
      // insertion distante à la position d'un curseur ne déplace pas ce curseur (positions relatives
      // Yjs), et le collage de A coupe le paragraphe là où est son curseur. Selon le moment, la
      // coupure emportait les premières lettres de B dans le paragraphe collé, ou le collage
      // tombait dans le paragraphe que B venait de créer. Le texte convergeait, mais la phrase de B
      // était coupée en deux. Ici, les deux curseurs sont en fin du même paragraphe : le collage
      // de A et le paragraphe de B s'insèrent après lui, dans un ordre quelconque, sans se couper.
      const complement = 'Précision de B : le cabinet emploie douze personnes.';
      await expect
        .poll(async () => (await editorB.innerText()) === (await editorA.innerText()))
        .toBe(true);
      await editorA.click();
      await pageA.keyboard.press('Control+End');
      await editorB.click();
      await pageB.keyboard.press('Control+End');
      await Promise.all([
        editorA.evaluate((node, value) => {
          const data = new DataTransfer();
          data.setData('text/plain', value);
          node.dispatchEvent(
            new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
          );
        }, `\n\n${last}`),
        (async () => {
          await pageB.keyboard.press('Enter');
          await pageB.keyboard.type(complement);
        })(),
      ]);

      // Le texte converge : mêmes contenus chez A et chez B, avec les deux contributions.
      // En cas d'échec, le message dit quelle condition manque et, si A et B diffèrent, montre
      // l'endroit du premier écart (et non la fin des textes, qui peut être identique).
      const normalized = async (editor: Locator): Promise<string> =>
        (await editor.innerText()).replace(/\s+/g, ' ').trim();
      await expect
        .poll(
          async () => {
            const [textA, textB] = await Promise.all([normalized(editorA), normalized(editorB)]);
            const equal = textA === textB;
            const hasComplement = textA.includes(complement);
            const hasLast = textA.includes('Objectifs de digitalisation');
            if (equal && hasComplement && hasLast) return 'convergé';
            let diff = 0;
            while (diff < textA.length && textA[diff] === textB[diff]) diff += 1;
            const around = (text: string): string => text.slice(Math.max(0, diff - 80), diff + 80);
            return [
              `identiques : ${equal}, précision de B entière : ${hasComplement}, dernier paragraphe : ${hasLast}`,
              equal
                ? `fin : …${textA.slice(-200)}`
                : `premier écart (${diff}) A : …${around(textA)}… | B : …${around(textB)}…`,
            ].join(' ; ');
          },
          { timeout: 20_000, intervals: [250, 500, 1000] },
        )
        .toBe('convergé');

      // A dépose un document (lu par le worker) et lance l'analyse de la description.
      await pageA.getByTestId('source-upload').setInputFiles({
        name: 'note-organisation.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from(PILOT_CONTRADICTORY_DOCUMENT, 'utf8'),
      });
      const item = pageA.getByTestId('source-item').filter({ hasText: 'note-organisation.txt' });
      await expect(item).toContainText('Texte lu, prêt à analyser', { timeout: 60_000 });
      await pageA.getByRole('button', { name: 'Analyser', exact: true }).click();
      await expect(pageA.getByText('Analyse terminée')).toBeVisible({ timeout: 120_000 });

      // B voit la version 1 apparaître sans recharger la page.
      await expect(pageB.getByTestId('model-version')).toContainText('1', { timeout: 10_000 });
      await expect(pageB.getByRole('tab', { name: /^Acteurs \(\d+\)/ })).toBeVisible();

      // Le document déposé est analysé à son tour : version 2 chez B, contradiction visible.
      await item
        .getByRole('button', { name: /^Analyser ce document : note-organisation.txt/ })
        .click();
      await expect(pageB.getByTestId('model-version')).toContainText('2', { timeout: 120_000 });
      await expect(pageA.getByText('Analyse terminée').first()).toBeVisible({ timeout: 120_000 });
      if (FAKE) {
        await expect(pageA.getByTestId('contradiction')).toContainText(
          'Contradiction entre sources',
        );
      }

      // 14 macroprocessus P01 à P14 extraits de la description.
      await pageA.getByRole('tab', { name: /^Activités \(\d+\)/ }).click();
      const codes = pageA.locator('.element-code').filter({ hasText: /^P\d\d$/ });
      if (FAKE) {
        await expect(codes).toHaveCount(14);
        await expect(codes.first()).toHaveText('P01');
        await expect(codes.last()).toHaveText('P14');
      }
      await screen(pageA, state, 'mission/analyse (résultats)');
      await screen(pageB, state, 'mission/analyse (résultats, second consultant)');
    });
  });

  // ------------------------------------------------------------------ 3. Questionnement
  test('3. A répond à 3 questions ; B traite les hypothèses (accepter, corriger, rejeter)', async () => {
    await step(3, 'Questionnement et hypothèses', async () => {
      const pageA = await sessions.page('A');
      const pageB = await sessions.page('B');
      await openAnalysis(pageA);
      await openAnalysis(pageB);

      // A : questions classées, trois réponses.
      const section = pageA.getByTestId('questions-section');
      await section.getByRole('button', { name: 'Préparer des questions' }).click();
      await expect(pageA.getByText('Questions prêtes')).toBeVisible({ timeout: 60_000 });
      const current = section.getByTestId('current-question');
      if (FAKE) await expect(current).toContainText(PILOT_QUESTION_ENVIRONMENT);
      await screen(pageA, state, 'mission/analyse (questions)');
      const answers = [PILOT_ANSWER_ENVIRONMENT, PILOT_ANSWER_SAISIE, PILOT_ANSWER_IMPUTATION];
      for (const [index, text] of answers.entries()) {
        await current.getByLabel('Votre réponse').fill(text);
        await current.getByRole('button', { name: 'Répondre' }).click();
        await expect(section.getByTestId('questions-treated')).toContainText(
          `Questions traitées (${index + 1})`,
          { timeout: 60_000 },
        );
      }
      await expect(
        pageA.getByRole('list', { name: 'Sources de la mission' }).getByText(/Réponse : /),
      ).toHaveCount(3);

      // B : hypothèses proposées ; A voit le décompte baisser sans recharger.
      const hypotheses = pageB.getByTestId('hypotheses-section');
      await hypotheses.getByRole('button', { name: 'Proposer des hypothèses' }).click();
      await expect(pageB.getByText('Propositions prêtes')).toBeVisible({ timeout: 60_000 });
      const total = await pageB.getByTestId('hypothesis-card').count();
      expect(total).toBeGreaterThanOrEqual(3);
      await screen(pageB, state, 'mission/analyse (hypothèses)');

      const accepted = FAKE
        ? hypothesisCard(pageB, 'Liasse fiscale')
        : pageB.getByTestId('hypothesis-card').first();
      await accepted.getByRole('button', { name: /^Accepter/ }).click();
      await expect(hypotheses.getByTestId('hypotheses-count')).toHaveText(`(${total - 1})`);
      await expect(pageA.getByTestId('hypotheses-count')).toHaveText(`(${total - 1})`, {
        timeout: 10_000,
      });

      const corrected = FAKE
        ? hypothesisCard(pageB, 'Saisonnalité de l’activité')
        : pageB.getByTestId('hypothesis-card').first();
      await corrected.getByRole('button', { name: /^Corriger/ }).click();
      const form = corrected.getByRole('form', { name: /^Correction de l’hypothèse/ });
      await expect(form).toBeVisible();
      await screen(pageB, state, 'mission/analyse (correction)');
      await form.getByLabel('Texte').fill('Pic de charge de mars à mai');
      await form.getByRole('button', { name: 'Enregistrer la correction' }).click();
      await expect(hypotheses.getByTestId('hypotheses-count')).toHaveText(`(${total - 2})`);

      const rejected = FAKE
        ? hypothesisCard(pageB, 'Logiciel de GED')
        : pageB.getByTestId('hypothesis-card').first();
      await rejected.getByRole('button', { name: /^Rejeter/ }).click();
      await rejected.getByLabel('Motif du rejet (facultatif)').fill('Pas de GED au cabinet');
      await rejected.getByRole('button', { name: 'Confirmer le rejet' }).click();
      await expect(hypotheses.getByTestId('hypotheses-count')).toHaveText(`(${total - 3})`);
      const archive = hypotheses.getByTestId('hypotheses-archive');
      await expect(archive).toContainText('Hypothèses rejetées (1)');

      // La synthèse du métier est confirmée par B ; elle alimente la fiche métier.
      await hypotheses.getByRole('button', { name: 'Proposer une synthèse du métier' }).click();
      await expect(pageB.getByText('Synthèse proposée')).toBeVisible({ timeout: 60_000 });
      await hypothesisCard(pageB, 'Synthèse du métier')
        .getByRole('button', { name: /^Accepter/ })
        .click();
      await expect(hypotheses.getByTestId('hypotheses-announcement')).toContainText(
        '« Synthèse du métier » est confirmée.',
      );
      await screen(pageB, state, 'mission/analyse (décisions)');
    });
  });

  // ------------------------------------------------------------------ 4. Livrables
  test('4. Les 4 livrables, les exports Word, PDF et Excel sans hypothèse ; A soumet, V commente puis valide le dossier', async () => {
    await step(4, 'Livrables, exports, validation du dossier', async () => {
      const pageA = await sessions.page('A');

      // Données, flux, règles et RACI : saisis par le consultant (le scénario factice n'en extrait pas).
      if (FAKE) {
        const me = (await (await pageA.request.get('/api/me')).json()) as {
          csrfToken: string;
          user: { id: string };
        };
        const head = await readModel(pageA);
        const ids = new Map(Object.values(head.elements).map((e) => [e.label, e.id]));
        const saved = await pageA.request.post(`${api()}/model/changes`, {
          headers: { 'x-csrf-token': me.csrfToken },
          data: {
            changeSet: pilotDeliverablesChangeSet({
              baseVersion: head.version,
              userId: me.user.id,
              at: new Date().toISOString(),
              idOf: (label) => {
                const id = ids.get(label);
                if (id === undefined) throw new Error(`Élément absent : ${label}`);
                return id;
              },
            }),
          },
        });
        expect(saved.status(), await saved.text()).toBe(201);
      }

      // Hypothèses restées sans décision : elles ne doivent figurer dans aucun livrable.
      const model = await readModel(pageA);
      state.undecided = Object.values(model.elements)
        .filter((e) => e.status.value === 'hypothesis' && e.label.length >= 8)
        .map((e) => e.label);
      if (FAKE) expect(state.undecided.length).toBeGreaterThan(0);

      await openAnalysis(pageA);
      await pageA.getByRole('link', { name: 'Voir les 4 livrables' }).click();
      await expect(pageA).toHaveURL(new RegExp(`/missions/${state.missionId}/livrables$`));
      await expect(pageA.getByTestId('deliverables-version')).toBeVisible({ timeout: 30_000 });
      const titles = [
        'Fiche métier et glossaire',
        'Acteurs et matrice RACI',
        'Dictionnaire de données et flux',
        'Registre des règles',
      ];
      for (const title of titles) {
        await expect(pageA.getByRole('heading', { level: 2, name: title })).toBeVisible();
      }
      if (FAKE) {
        const raci = pageA.getByTestId('table-raci').locator('table');
        const production = raci.locator('tbody tr').filter({ hasText: 'Production comptable' });
        const roles = (await production.locator('td').allInnerTexts()).filter((c) => c !== '');
        expect(roles.sort()).toEqual(['A', 'C', 'I', 'R']);
      }
      const body = await pageA.locator('main').innerText();
      for (const label of state.undecided) expect(body, label).not.toContain(label);
      await screen(pageA, state, 'mission/livrables');

      // Exports Word, PDF et Excel, relus : aucune hypothèse non décidée.
      const files: Record<string, Buffer> = {};
      for (const [format, label] of [
        ['docx', 'Word'],
        ['xlsx', 'Excel'],
        ['pdf', 'PDF'],
      ] as const) {
        await pageA.getByRole('button', { name: `Exporter en ${label}` }).click();
        await expect(pageA.getByText(`Le fichier ${label} est prêt.`)).toBeVisible({
          timeout: 120_000,
        });
        const row = pageA
          .getByTestId('export-file')
          .filter({ has: pageA.getByRole('rowheader', { name: label }) });
        const file = await download(pageA, () =>
          row.getByRole('button', { name: /^Télécharger le fichier/ }).click(),
        );
        expect(file.filename).toMatch(new RegExp(`^dossier-analyse-.+-v\\d+\\.${format}$`));
        files[format] = file.bytes;
      }
      await screen(pageA, state, 'mission/livrables (exports)');
      const html = (await mammoth.convertToHtml({ buffer: files['docx'] as Buffer })).value;
      for (const title of titles) expect(html).toContain(`<h1>${title}</h1>`);
      const raw = (await mammoth.extractRawText({ buffer: files['docx'] as Buffer })).value;
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(files['xlsx'] as unknown as ArrayBuffer);
      const cells: string[] = [];
      workbook.eachSheet((sheet) =>
        sheet.eachRow((row) => row.eachCell((cell) => cells.push(String(cell.value ?? '')))),
      );
      expect(workbook.worksheets.map((s) => s.name)).toContain('RACI');
      const pdf = await getDocumentProxy(new Uint8Array(files['pdf'] as Buffer));
      const pdfText = (await extractText(pdf, { mergePages: true })).text.replace(/\s+/g, ' ');
      expect(((await pdf.getOutline()) ?? []).length).toBeGreaterThan(0);
      for (const label of state.undecided) {
        expect(raw, `Word : ${label}`).not.toContain(label);
        expect(cells.join('\n'), `Excel : ${label}`).not.toContain(label);
        expect(pdfText, `PDF : ${label}`).not.toContain(label);
      }

      // Soumission au validateur : la boîte liste les hypothèses exclues.
      await openAnalysis(pageA);
      await pageA.getByRole('button', { name: 'Soumettre au validateur' }).click();
      const dialog = pageA.getByTestId('submit-dialog');
      await expect(dialog.getByTestId('submit-included')).toContainText('éléments seront soumis');
      if (FAKE)
        await expect(dialog.getByTestId('submit-excluded-title')).toContainText(
          'Hypothèses exclues',
        );
      await screen(pageA, state, 'mission/analyse (soumission)');
      await dialog.getByRole('button', { name: /^Soumettre la version/ }).click();
      await expect(pageA).toHaveURL(new RegExp(`/missions/${state.missionId}/validation$`));
      await expect(pageA.getByTestId('step-analysis_dossier')).toContainText(
        'en cours de validation',
      );
      await screen(pageA, state, 'mission/validation (consultant)');

      // V : lit la version figée, commente, puis valide.
      const pageV = await sessions.page('V');
      await pageV.goto(`/missions/${state.missionId}/validation`);
      await expect(
        pageV.getByRole('heading', { level: 1, name: 'Validez le dossier d’analyse' }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(pageV.getByTestId('frozen-notice')).toContainText('figée');
      const text = await pageV.locator('main').innerText();
      for (const label of state.undecided) expect(text, label).not.toContain(label);
      await screen(pageV, state, 'validation/dossier (validateur)');
      await pageV.getByRole('tab', { name: 'Éléments' }).click();
      await pageV
        .getByTestId('element-row')
        .first()
        .getByRole('button', { name: /^Commentaires sur/ })
        .click();
      const thread = pageV.getByTestId('comment-thread');
      await thread
        .getByRole('textbox', { name: 'Votre commentaire' })
        .fill('Cet élément est-il complet ?');
      await thread.getByRole('button', { name: 'Envoyer' }).click();
      await expect(pageV.getByTestId('comment')).toContainText('Cet élément est-il complet ?');
      await pageV.getByRole('tab', { name: 'Discussion' }).click();
      await pageV
        .getByRole('textbox', { name: 'Votre commentaire' })
        .fill('Merci de confirmer les délais de relance.');
      await pageV.getByRole('button', { name: 'Envoyer' }).click();
      await expect(pageV.getByTestId('comment')).toContainText('délais de relance');
      await screen(pageV, state, 'validation/discussion');

      // A voit le commentaire du validateur sans recharger.
      await pageA.getByRole('tab', { name: 'Discussion' }).click();
      await expect(pageA.getByTestId('comment')).toContainText('délais de relance', {
        timeout: 15_000,
      });

      await pageV.getByRole('tab', { name: 'Dossier' }).click();
      await pageV.getByRole('button', { name: 'Valider le dossier' }).click();
      const validate = pageV.getByTestId('validate-dialog');
      await validate
        .getByRole('textbox', { name: 'Commentaire de validation (facultatif)' })
        .fill('Dossier conforme à nos pratiques.');
      await screen(pageV, state, 'validation/confirmation');
      await validate.getByRole('button', { name: 'Confirmer la validation' }).click();
      await expect(pageV.getByTestId('validated-banner')).toContainText('Dossier validé le', {
        timeout: 30_000,
      });
      await expect(pageV.getByTestId('step-as_is')).toContainText('2. AS-IS : à soumettre');
      const mission = (await (
        await pageV.request.get(`/api/missions/${state.missionId}`)
      ).json()) as {
        phase: string;
      };
      expect(mission.phase).toBe('mapping');
      await screen(pageV, state, 'validation/dossier validé');
    });
  });

  // ------------------------------------------------------------------ 5. Cartographie
  test('5. Enchaînements, cartographie des 14 processus (niveaux 0 à 3) et modification par dialogue vue par B', async () => {
    await step(5, 'Enchaînements et cartographie', async () => {
      const pageA = await sessions.page('A');
      const pageB = await sessions.page('B');
      await pageA.goto(`/missions/${state.missionId}/cartographie`);
      await pageA.getByRole('tab', { name: 'Enchaînements des processus' }).click();
      await expect(pageA.getByTestId('flow-macro')).toHaveCount(14, { timeout: 30_000 });
      await screen(pageA, state, 'mission/cartographie (enchaînements)');

      // Tous les enchaînements (niveau 2), puis le niveau 3 de l'exemple P04 [PO-2].
      await pageA.getByRole('button', { name: 'Construire tous les enchaînements' }).click();
      await expect(pageA.getByTestId('flow-summary')).toHaveText(
        /^(\d+) processus sur \1 ont un enchaînement\.$/,
        {
          timeout: 240_000,
        },
      );
      await expect(pageA.getByTestId('flow-failure')).toHaveCount(0);
      const row = pageA.getByTestId('flow-row').filter({ hasText: 'Relances clients' });
      const task = row
        .getByTestId('flow-task')
        .filter({ hasText: 'Relance des pièces manquantes' });
      await task.getByRole('button', { name: /^Détailler la tâche/ }).click();
      await expect(task).toContainText('Niveau 3 construit', { timeout: 120_000 });
      await screen(pageA, state, 'mission/cartographie (niveau 3 construit)');

      // Confirmation : « Tout confirmer » sur P04, puis les autres processus par l'API.
      await row.getByRole('button', { name: /^Tout confirmer/ }).click();
      await expect(row).toContainText('Tout est examiné', { timeout: 30_000 });
      const headers = await csrf(pageA);
      const overview = (await (await pageA.request.get(`${api()}/mapping/processes`)).json()) as {
        processes: { id: string }[];
      };
      expect(overview.processes.length).toBeGreaterThanOrEqual(14);
      for (const process of overview.processes) {
        const res = await pageA.request.post(`${api()}/mapping/processes/${process.id}/decision`, {
          headers,
          data: { decision: 'accept' },
        });
        expect([201, 409], await res.text()).toContain(res.status());
      }
      const model = await readModel(pageA);
      const relance = Object.values(model.elements).find(
        (e) =>
          e.kind === 'activity' &&
          e.level === 'task' &&
          e.label === 'Relance des pièces manquantes',
      );
      if (relance?.parentId !== undefined) {
        await pageA.request.post(`${api()}/mapping/processes/${relance.parentId}/decision`, {
          headers,
          data: { decision: 'accept', taskId: relance.id },
        });
      }

      // Visionneuse : niveau 0 (P01 à P14), niveau 1 de chaque macroprocessus, niveau 2, niveau 3.
      await pageA.goto(`/missions/${state.missionId}/cartographie`);
      const viewer = pageA.getByTestId('mapping-viewer');
      await expect(viewer).toBeVisible({ timeout: 30_000 });
      await expect(pageA.getByTestId('crumb-current')).toHaveText('Niveau 0 · 14 macroprocessus');
      await expect(pageA.getByTestId('simple-card')).toHaveCount(14);
      await screen(pageA, state, 'mission/cartographie (niveau 0)');
      const drill = async (code: string): Promise<void> => {
        await pageA
          .locator(`[data-testid="simple-card"][data-element-code="${code}"]`)
          .locator('xpath=ancestor::li[1]')
          .getByRole('button', { name: /^Ouvrir le niveau inférieur de/ })
          .click();
      };
      for (let n = 1; n <= 14; n += 1) {
        const code = `P${String(n).padStart(2, '0')}`;
        await drill(code);
        await expect(viewer).toHaveAttribute('data-diagram', /^L1:/, { timeout: 15_000 });
        await expect(pageA.getByTestId('crumb-current')).toContainText(code);
        expect(
          await pageA.getByTestId('simple-card').count(),
          `niveau 1 de ${code}`,
        ).toBeGreaterThan(0);
        if (code === 'P04') await screen(pageA, state, 'mission/cartographie (niveau 1)');
        await pageA.getByTestId('level-up').click();
        await expect(viewer).toHaveAttribute('data-diagram', 'L0');
      }
      // P04 > « Relances clients » (niveau 2) > « Relance des pièces manquantes » (niveau 3).
      await drill('P04');
      const relances = pageA.getByTestId('simple-card').filter({ hasText: 'Relances clients' });
      await relances
        .locator('xpath=ancestor::li[1]')
        .getByRole('button', { name: /^Ouvrir le niveau inférieur de/ })
        .click();
      await expect(viewer).toHaveAttribute('data-diagram', /^L2:/);
      await expect(
        pageA.getByTestId('simple-card').filter({ hasText: 'Début' }).first(),
      ).toBeVisible();
      await screen(pageA, state, 'mission/cartographie (niveau 2)');
      await pageA
        .getByTestId('simple-card')
        .filter({ hasText: 'Relance des pièces manquantes' })
        .locator('xpath=ancestor::li[1]')
        .getByRole('button', { name: /^Ouvrir le niveau inférieur de/ })
        .click();
      await expect(viewer).toHaveAttribute('data-diagram', /^L3:/);
      expect(await pageA.getByTestId('simple-card').count()).toBeGreaterThanOrEqual(6);
      await screen(pageA, state, 'mission/cartographie (niveau 3)');

      // Vue BPMN et alternative textuelle d'un niveau 2 : mêmes étapes.
      await pageA.getByTestId('view-bpmn').click();
      await expect(pageA.getByTestId('bpmn-canvas')).toHaveAttribute('data-diagram', /^L3:/, {
        timeout: 30_000,
      });
      await screen(pageA, state, 'mission/cartographie (BPMN)');
      await pageA.getByTestId('view-simple').click();

      // Modification par dialogue : A demande, lit l'aperçu, applique ; B voit le redessin.
      const openControl = async (page: Page): Promise<void> => {
        await page.goto(`/missions/${state.missionId}/cartographie`);
        await expect(page.getByTestId('mapping-viewer')).toBeVisible({ timeout: 30_000 });
        await page
          .locator('[data-testid="simple-card"][data-element-code="P06"]')
          .locator('xpath=ancestor::li[1]')
          .getByRole('button', { name: /^Ouvrir le niveau inférieur de/ })
          .click();
        await expect(page.getByTestId('mapping-viewer')).toHaveAttribute('data-diagram', /^L1:/);
        await page
          .getByTestId('simple-card')
          .filter({ hasText: CONTROL })
          .locator('xpath=ancestor::li[1]')
          .getByRole('button', { name: /^Ouvrir le niveau inférieur de/ })
          .click();
        await expect(page.getByTestId('mapping-viewer')).toHaveAttribute('data-diagram', /^L2:/);
        await expect(page.getByTestId('dialogue-panel')).toBeVisible();
        await expect(page.getByText('Coédition active')).toBeVisible({ timeout: 20_000 });
      };
      await openControl(pageA);
      await openControl(pageB);
      const versionBefore = (await readModel(pageA)).version;
      await pageA.getByRole('textbox', { name: 'Nouvelle demande' }).fill(INSTRUCTION);
      await pageA.getByTestId('dialogue-send').click();
      const proposal = pageA.getByTestId('proposal').last();
      await expect(proposal).toHaveAttribute('data-status', 'pending', { timeout: 60_000 });
      if (FAKE) {
        await expect(proposal.getByTestId('proposal-changes')).toContainText(VALIDATION);
        await expect(pageA.getByTestId('preview-after')).toBeVisible();
      }
      await screen(pageA, state, 'mission/cartographie (dialogue : aperçu)');
      expect((await readModel(pageA)).version).toBe(versionBefore);
      await proposal.getByTestId('proposal-apply').click();
      await expect(proposal).toHaveAttribute('data-status', 'applied', { timeout: 30_000 });
      expect((await readModel(pageA)).version).toBe(versionBefore + 1);
      if (FAKE) {
        await expect(pageB.getByTestId('simple-card').filter({ hasText: VALIDATION })).toHaveCount(
          1,
          { timeout: 10_000 },
        );
      }
      await screen(pageB, state, 'mission/cartographie (dialogue : redessin vu par B)');
    });
  });

  // ------------------------------------------------------------------ 6. AS-IS
  test('6. A soumet l’AS-IS ; V parcourt la cartographie figée et la valide', async () => {
    await step(6, 'Validation de l’AS-IS', async () => {
      const pageA = await sessions.page('A');
      await pageA.goto(`/missions/${state.missionId}/cartographie`);
      const card = pageA.getByTestId('asis-card');
      await expect(card).toContainText('Valider l’AS-IS', { timeout: 30_000 });
      await screen(pageA, state, 'mission/cartographie (AS-IS)');
      await card.getByRole('button', { name: 'Soumettre l’AS-IS au validateur' }).click();
      const dialog = pageA.getByTestId('submit-dialog');
      await expect(dialog).toContainText('de la cartographie', { timeout: 20_000 });
      await screen(pageA, state, 'mission/cartographie (soumission AS-IS)');
      await dialog.getByRole('button', { name: /^Soumettre la version/ }).click();
      await expect(pageA).toHaveURL(new RegExp(`/missions/${state.missionId}/validation$`), {
        timeout: 30_000,
      });
      await expect(pageA.getByTestId('step-as_is')).toContainText('en cours de validation');

      const pageV = await sessions.page('V');
      await pageV.goto(`/missions/${state.missionId}/validation`);
      await expect(pageV.getByTestId('step-as_is')).toContainText('2. AS-IS');
      await pageV.getByRole('tab', { name: 'Cartographie' }).click();
      const mapping = pageV.getByTestId('frozen-mapping');
      await expect(mapping).toBeVisible({ timeout: 30_000 });
      await expect(mapping).toHaveAttribute('data-diagram', 'L0');
      await expect(mapping.getByTestId('simple-card')).toHaveCount(14);
      await screen(pageV, state, 'validation/AS-IS figé (niveau 0)');
      await mapping
        .getByTestId('simple-card')
        .filter({ hasText: 'Collecte documentaire' })
        .locator('xpath=..')
        .getByTestId('simple-open')
        .click();
      await expect(mapping).toHaveAttribute('data-diagram', /^L1:/);
      await mapping
        .getByTestId('simple-card')
        .filter({ hasText: 'Relances clients' })
        .locator('xpath=..')
        .getByTestId('simple-open')
        .click();
      await expect(mapping).toHaveAttribute('data-diagram', /^L2:/);
      await mapping
        .getByTestId('simple-card')
        .filter({ hasText: 'Relance des pièces manquantes' })
        .first()
        .click();
      const thread = mapping.getByTestId('comment-thread');
      await thread
        .getByRole('textbox', { name: 'Votre commentaire' })
        .fill('La relance part-elle toujours à J+7 ?');
      await thread.getByRole('button', { name: 'Envoyer' }).click();
      await expect(thread.getByTestId('comment')).toContainText('La relance part-elle toujours', {
        timeout: 15_000,
      });
      await screen(pageV, state, 'validation/AS-IS figé (niveau 2)');

      await pageV.getByRole('button', { name: 'Valider le dossier' }).click();
      const validate = pageV.getByTestId('validate-dialog');
      await validate
        .getByRole('textbox', { name: 'Commentaire de validation (facultatif)' })
        .fill('AS-IS conforme à notre fonctionnement actuel.');
      await validate.getByRole('button', { name: 'Confirmer la validation' }).click();
      await expect(pageV.getByTestId('validated-banner')).toContainText('validé le', {
        timeout: 30_000,
      });
      await expect(pageV.getByTestId('step-as_is')).toContainText('2. AS-IS : validé');
      const mission = (await (
        await pageV.request.get(`/api/missions/${state.missionId}`)
      ).json()) as {
        phase: string;
      };
      expect(mission.phase).toBe('transformation');
      await screen(pageV, state, 'validation/AS-IS validé');
      state.asIsVersion = (await readModel(pageA)).version;
    });
  });

  // ------------------------------------------------------------------ 7. Diagnostic et TO-BE
  test('7. Diagnostic, optimisations, soumission du TO-BE ; V accepte, refuse en cascade, A propose une alternative, V clôt', async () => {
    await step(7, 'Diagnostic, optimisations, validation du TO-BE', async () => {
      const pageA = await sessions.page('A');
      const pageV = await sessions.page('V');

      // Diagnostic.
      await pageA.goto(`/missions/${state.missionId}/diagnostic`);
      await expect(pageA.getByTestId('diagnostic-page')).toBeVisible({ timeout: 30_000 });
      await pageA.getByTestId('run-diagnostic').click();
      await expect(pageA.getByTestId('diagnostic-summary')).not.toHaveText(/^0 constats/, {
        timeout: 240_000,
      });
      await expect(pageA.getByTestId('diagnostic-progress')).toHaveCount(0, { timeout: 240_000 });
      await expect(pageA.getByTestId('diagnostic-failure')).toHaveCount(0);
      await screen(pageA, state, 'mission/diagnostic');
      const headers = await csrf(pageA);
      const findings = Object.values((await readModel(pageA)).elements).filter(
        (e) => e.kind === 'finding' && e.status.value === 'hypothesis',
      );
      expect(findings.length).toBeGreaterThan(0);
      for (const finding of findings) {
        const res = await pageA.request.post(`${api()}/elements/${finding.id}/decision`, {
          headers,
          data: { decision: 'accept' },
        });
        expect(res.status(), await res.text()).toBe(201);
      }

      // Optimisations : propositions, gains, matrice, confirmation une à une.
      await pageA.goto(`/missions/${state.missionId}/to-be`);
      await expect(pageA.getByTestId('optimisations-summary')).toContainText('sans optimisation', {
        timeout: 30_000,
      });
      await pageA.getByTestId('run-optimisations').click();
      await expect(pageA.getByTestId('optimisation-card').first()).toBeVisible({
        timeout: 240_000,
      });
      await expect(pageA.getByTestId('optimisations-progress')).toHaveCount(0, {
        timeout: 240_000,
      });
      await expect(pageA.getByTestId('optimisations-failure')).toHaveCount(0);
      const cards = pageA.getByTestId('optimisation-card');
      const count = await cards.count();
      expect(count).toBeGreaterThanOrEqual(FAKE ? 6 : 1);
      await expect(cards.first().getByTestId('optimisation-gain')).toContainText('€/an');
      await expect(pageA.getByTestId('matrix-section')).toBeVisible();
      await screen(pageA, state, 'mission/to-be (propositions)');
      const confirm = pageA.locator(
        '[data-testid="optimisation-card"][data-status="hypothesis"] [data-testid="optimisation-confirm"]',
      );
      for (let guard = 0; guard < 40 && (await confirm.count()) > 0; guard += 1) {
        const left = await confirm.count();
        await confirm.first().click();
        await expect(confirm).toHaveCount(left - 1, { timeout: 15_000 });
      }
      await screen(pageA, state, 'mission/to-be (confirmées)');
      await pageA.getByTestId('submit-to_be').click();
      const submit = pageA.getByTestId('submit-dialog');
      await expect(submit).toContainText('optimisations confirmées seront soumises', {
        timeout: 20_000,
      });
      await screen(pageA, state, 'mission/to-be (soumission)');
      await submit.getByRole('button', { name: /^Soumettre la version/ }).click();
      await expect(pageA).toHaveURL(new RegExp(`/missions/${state.missionId}/validation$`), {
        timeout: 30_000,
      });

      // V : une carte par optimisation, dépendances visibles avant toute décision.
      await pageV.goto(`/missions/${state.missionId}/validation`);
      await expect(pageV.getByTestId('tobe-panel')).toBeVisible({ timeout: 30_000 });
      await expect(
        pageV.getByRole('heading', { level: 1, name: 'Validez les optimisations proposées' }),
      ).toBeVisible();
      const infos = await pageV.getByTestId('tobe-card').evaluateAll((nodes) =>
        nodes.map((n) => {
          const parse = (id: string): string[] =>
            (n.querySelector(`[data-testid="${id}"]`)?.textContent ?? '').match(/OPT-\d+/g) ?? [];
          return {
            code: n.getAttribute('data-code') ?? '',
            dependsOn: parse('tobe-depends'),
            dependents: parse('tobe-dependents'),
          };
        }),
      );
      await screen(pageV, state, 'validation/TO-BE (manche 1)');
      const tail = infos.find((x) => x.dependsOn.length > 0 && x.dependents.length === 0);
      const middle = infos.find((x) => x.code === tail?.dependsOn[0]);
      const root = infos.find((x) => x.code === middle?.dependsOn[0]);
      if (FAKE) expect(root, 'chaîne A ← B ← C').toBeDefined();
      state.chain =
        root !== undefined && middle !== undefined && tail !== undefined
          ? { a: root.code, b: middle.code, c: tail.code }
          : null;
      await expect(pageV.getByTestId('tobe-close')).toBeDisabled();

      // Accepter C (sous réserve), puis refuser A : la boîte annonce le refus de B et C.
      if (state.chain !== null) {
        const { a, b, c } = state.chain;
        await tobeCard(pageV, c)
          .getByRole('button', { name: `Accepter ${c}`, exact: true })
          .click();
        await expect(tobeState(pageV, c)).toContainText(`Acceptée sous réserve de ${b}`, {
          timeout: 15_000,
        });
        await pageV
          .getByRole('textbox', { name: `Commentaire sur ${a} (facultatif)` })
          .fill(REFUSAL_COMMENT);
        await tobeCard(pageV, a)
          .getByRole('button', { name: `Refuser ${a}`, exact: true })
          .click();
        const cascade = pageV.getByTestId('cascade-dialog');
        await expect(cascade).toBeVisible({ timeout: 15_000 });
        await expect(cascade.getByTestId('cascade-list').locator('li')).toHaveCount(2);
        await expect(cascade.getByTestId('cascade-list')).toContainText(b);
        await expect(cascade.getByTestId('cascade-list')).toContainText(c);
        await screen(pageV, state, 'validation/TO-BE (cascade annoncée)');
        // Rien n'est décidé avant la confirmation.
        const submissions = (await (await pageV.request.get(`${api()}/submissions`)).json()) as {
          id: string;
          kind: string;
        }[];
        const sid = submissions.find((s) => s.kind === 'to_be')?.id ?? '';
        const preview = (await (
          await pageV.request.get(`${api()}/submissions/${sid}/to-be`)
        ).json()) as { optimisations: { code: string; state: string }[] };
        expect(preview.optimisations.find((o) => o.code === a)?.state).toBe('undecided');
        await cascade.getByTestId('cascade-confirm').click();
        await expect(cascade).toHaveCount(0, { timeout: 15_000 });
        await expect(tobeState(pageV, a)).toHaveText('Refusée', { timeout: 15_000 });
        for (const code of [b, c]) {
          await expect(tobeState(pageV, code)).toHaveText(`Refusée en cascade (dépend de ${a})`);
        }
        await expect(tobeCard(pageV, a).getByTestId('tobe-decision')).toContainText(
          REFUSAL_COMMENT,
        );
        await screen(pageV, state, 'validation/TO-BE (cascade appliquée)');
      }

      // Refus direct d'une optimisation indépendante : rien d'autre ne bouge.
      const free = await pageV
        .locator('[data-testid="tobe-card"][data-state="undecided"]')
        .evaluateAll((nodes) =>
          nodes
            .filter(
              (n) =>
                (
                  (n.querySelector('[data-testid="tobe-depends"]')?.textContent ?? '').match(
                    /OPT-\d+/g,
                  ) ?? []
                ).length === 0 &&
                (
                  (n.querySelector('[data-testid="tobe-dependents"]')?.textContent ?? '').match(
                    /OPT-\d+/g,
                  ) ?? []
                ).length === 0,
            )
            .map((n) => n.getAttribute('data-code') ?? ''),
        );
      if (free[0] !== undefined) {
        state.leaf = free[0];
        await tobeCard(pageV, state.leaf)
          .getByRole('button', { name: `Refuser ${state.leaf}`, exact: true })
          .click();
        await expect(tobeState(pageV, state.leaf)).toHaveText('Refusée', { timeout: 15_000 });
        await expect(pageV.getByTestId('cascade-dialog')).toHaveCount(0);
      }
      await expect(pageV.getByTestId('tobe-close')).toBeDisabled();

      // A propose une alternative au refus direct de A, la confirme et soumet la manche 2.
      if (state.chain !== null) {
        const { a, b, c } = state.chain;
        await pageA.goto(`/missions/${state.missionId}/validation`);
        await expect(pageA.getByTestId('tobe-panel')).toBeVisible({ timeout: 30_000 });
        await expect(tobeState(pageA, a)).toHaveText('Refusée');
        await expect(tobeCard(pageA, a).getByTestId('tobe-alternative')).toBeVisible();
        await expect(tobeCard(pageA, b).getByTestId('tobe-alternative')).toHaveCount(0);
        await expect(tobeCard(pageA, c).getByTestId('tobe-alternative')).toHaveCount(0);
        await screen(pageA, state, 'validation/TO-BE (vue du consultant)');
        await tobeCard(pageA, a)
          .getByRole('button', { name: `Proposer une alternative à ${a}`, exact: true })
          .click();
        await expect(pageA.getByText(/Alternative OPT-\d+ proposée/)).toBeVisible({
          timeout: 120_000,
        });
        await pageA.goto(`/missions/${state.missionId}/to-be`);
        const alternativeCard = pageA
          .locator('[data-testid="optimisation-card"]')
          .filter({ has: pageA.getByTestId('optimisation-alternative-of') });
        await expect(alternativeCard).toHaveCount(1, { timeout: 30_000 });
        state.alternative = (await alternativeCard.getAttribute('data-code')) ?? '';
        await expect(alternativeCard).toHaveAttribute('data-status', 'hypothesis');
        await alternativeCard.getByTestId('optimisation-confirm').click();
        await expect(alternativeCard).toHaveAttribute('data-status', 'confirmed', {
          timeout: 15_000,
        });
        await screen(pageA, state, 'mission/to-be (alternative)');
        await pageA.getByTestId('submit-to_be').click();
        const again = pageA.getByTestId('submit-dialog');
        await expect(again).toContainText('optimisations confirmées seront soumises', {
          timeout: 20_000,
        });
        await again.getByRole('button', { name: /^Soumettre la version/ }).click();
        await expect(pageA).toHaveURL(new RegExp(`/missions/${state.missionId}/validation$`), {
          timeout: 30_000,
        });

        // V accepte l'alternative en manche 2, décide le reste et clôt.
        await pageV.goto(`/missions/${state.missionId}/validation`);
        await expect(pageV.getByTestId('submission-title')).toContainText('n°2', {
          timeout: 30_000,
        });
        await expect(tobeState(pageV, a)).toHaveText('Refusée');
        await expect(tobeState(pageV, state.alternative)).toHaveText('À décider');
        await tobeCard(pageV, state.alternative)
          .getByRole('button', { name: `Accepter ${state.alternative}`, exact: true })
          .click();
        await expect(tobeState(pageV, state.alternative)).toHaveText('Acceptée', {
          timeout: 15_000,
        });
      }
      const undecided = pageV.locator('[data-testid="tobe-card"][data-state="undecided"]');
      for (let guard = 0; guard < 30 && (await undecided.count()) > 0; guard += 1) {
        const left = await undecided.count();
        await undecided.first().getByTestId('tobe-accept').click();
        await expect(undecided).toHaveCount(left - 1, { timeout: 15_000 });
      }
      await expect(pageV.getByTestId('tobe-count-undecided')).toContainText('0 à décider');
      await screen(pageV, state, 'validation/TO-BE (manche 2)');
      await pageV.getByTestId('tobe-close').click();
      const closeDialog = pageV.getByTestId('tobe-close-dialog');
      await expect(closeDialog).toContainText('seules optimisations acceptées');
      await closeDialog.getByRole('textbox').fill('Merci, le TO-BE nous convient.');
      await screen(pageV, state, 'validation/TO-BE (clôture)');
      await closeDialog.getByTestId('tobe-close-confirm').click();
      await expect(pageV.getByTestId('tobe-closed-banner')).toContainText(
        'Le TO-BE recomposé est la version',
        { timeout: 30_000 },
      );
      await screen(pageV, state, 'validation/TO-BE (clos)');

      // Le TO-BE recomposé ne contient que les optimisations acceptées.
      const submissions = (await (await pageA.request.get(`${api()}/submissions`)).json()) as {
        id: string;
        kind: string;
        status: string;
      }[];
      const closed = submissions.find((s) => s.kind === 'to_be' && s.status === 'closed');
      expect(closed).toBeDefined();
      const review = (await (
        await pageA.request.get(`${api()}/submissions/${closed?.id}/to-be`)
      ).json()) as { compositionVersion: number; optimisations: { code: string; state: string }[] };
      state.toBeVersion = review.compositionVersion;
      expect(state.toBeVersion).toBeGreaterThan(state.asIsVersion);
      const states = new Map(review.optimisations.map((o) => [o.code, o.state]));
      if (state.chain !== null) {
        for (const code of [state.chain.a, state.chain.b, state.chain.c]) {
          expect(states.get(code), code).toBe('rejected');
        }
        expect(states.get(state.alternative)).toBe('accepted');
      }
      if (state.leaf !== '') expect(states.get(state.leaf)).toBe('rejected');
      expect([...states.values()]).toContain('accepted');
    });
  });

  // ------------------------------------------------------------------ 8. Exports
  test('8. Rapport de mission (Word, PDF, Excel) et export BPMN : XSD et import bpmn-js vérifiés', async ({
    browser,
  }) => {
    await step(8, 'Exports et BPMN', async () => {
      const pageA = await sessions.page('A');
      await pageA.goto(`/missions/${state.missionId}/exports`);
      await expect(pageA.getByTestId('report-scope')).toContainText(
        'TO-BE recomposé à la clôture de la validation',
        { timeout: 30_000 },
      );
      await screen(pageA, state, 'mission/exports');

      // Rapport en Word, PDF et Excel, téléchargés et relus.
      const panel = pageA.getByTestId('export-panel-report');
      const files: Record<string, Buffer> = {};
      for (const [format, label] of [
        ['docx', 'Word'],
        ['xlsx', 'Excel'],
        ['pdf', 'PDF'],
      ] as const) {
        await panel.getByRole('button', { name: `Rapport en ${label}` }).click();
        await expect(pageA.getByText(`Le fichier ${label} est prêt.`)).toBeVisible({
          timeout: 180_000,
        });
        const row = panel
          .getByTestId('export-file')
          .filter({ has: pageA.getByRole('rowheader', { name: label }) });
        const file = await download(pageA, () =>
          row.getByRole('button', { name: /^Télécharger le fichier/ }).click(),
        );
        expect(file.filename).toMatch(new RegExp(`^rapport-mission-.+-v\\d+\\.${format}$`));
        files[format] = file.bytes;
      }
      await screen(pageA, state, 'mission/exports (rapport produit)');

      const html = (await mammoth.convertToHtml({ buffer: files['docx'] as Buffer })).value;
      for (const part of REPORT_PARTS) expect(html, part).toContain(`>${part}</h1>`);
      for (const level of ['0', '1', '2']) {
        expect(html, `diagramme du niveau ${level}`).toContain(`Niveau ${level} :`);
      }
      expect((html.match(/<img /g) ?? []).length).toBeGreaterThanOrEqual(3);
      if (FAKE) expect(html).toContain(REFUSAL_COMMENT);
      const pdf = await getDocumentProxy(new Uint8Array(files['pdf'] as Buffer));
      interface Bookmark {
        title: string;
        items: Bookmark[];
      }
      const flatten = (items: Bookmark[]): string[] =>
        items.flatMap((item) => [item.title, ...flatten(item.items)]);
      const outline = flatten(((await pdf.getOutline()) as Bookmark[] | null) ?? []);
      for (const part of REPORT_PARTS) expect(outline.join('|'), part).toContain(part.slice(3));
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(files['xlsx'] as unknown as ArrayBuffer);
      const optimisations = workbook.getWorksheet('Optimisations');
      expect(optimisations).toBeDefined();
      expect((optimisations?.rowCount ?? 0) - 1).toBeGreaterThanOrEqual(FAKE ? 9 : 1);

      // ZIP BPMN de l'AS-IS et du TO-BE : XSD (xmllint) puis import dans bpmn-js sans avertissement.
      const require = createRequire(import.meta.url);
      const xsd = join(
        dirname(require.resolve('bpmn-moddle/package.json')),
        'resources/bpmn/xsd/BPMN20.xsd',
      );
      const modelerScript = join(
        dirname(require.resolve('bpmn-js/package.json')),
        'dist/bpmn-modeler.production.min.js',
      );
      const checker = await browser.newContext();
      const blank = await checker.newPage();
      await blank.setContent('<div id="canvas" style="width:1200px;height:800px"></div>');
      await blank.addScriptTag({ path: modelerScript });
      const outDir = test.info().outputPath('bpmn');
      mkdirSync(outDir, { recursive: true });
      for (const [scope, label] of [
        ['as-is', 'de l’AS-IS'],
        ['to-be', 'du TO-BE'],
      ] as const) {
        const zip = await download(pageA, () =>
          pageA.getByRole('button', { name: `Télécharger le ZIP BPMN ${label}` }).click(),
        );
        expect(zip.filename).toMatch(new RegExp(`^bpmn-${scope}-.+-v\\d+\\.zip$`));
        writeFileSync(join(outDir, zip.filename), zip.bytes);
        const archive = await JSZip.loadAsync(zip.bytes);
        const names = Object.keys(archive.files).filter((name) => name.endsWith('.bpmn'));
        expect(names).toContain('L0.bpmn');
        expect(names).toContain('cartographie-complete.bpmn');
        expect(names.filter((n) => n.startsWith('L1-')).length).toBeGreaterThanOrEqual(14);
        expect(names.filter((n) => n.startsWith('L2-')).length).toBeGreaterThan(20);
        expect(names.filter((n) => n.startsWith('L3-')).length).toBeGreaterThanOrEqual(1);
        for (const name of names) {
          const xml = (await archive.file(name)?.async('string')) ?? '';
          const path = join(outDir, `${scope}-${name}`);
          writeFileSync(path, xml);
          const lint = spawnSync('xmllint', ['--noout', '--schema', xsd, path], {
            encoding: 'utf8',
          });
          expect(lint.stderr, `${scope}/${name} : XSD`).toContain('validates');
          const imported = await blank.evaluate(async (source) => {
            const w = window as unknown as {
              BpmnJS: new (options: unknown) => {
                importXML: (xml: string) => Promise<{ warnings: { message: string }[] }>;
                destroy: () => void;
              };
            };
            document.getElementById('canvas')!.innerHTML = '';
            const modeler = new w.BpmnJS({ container: '#canvas' });
            try {
              const { warnings } = await modeler.importXML(source);
              return warnings.map((warning) => warning.message);
            } catch (error) {
              return [`Erreur d'import : ${String(error)}`];
            } finally {
              modeler.destroy();
            }
          }, xml);
          expect(imported, `${scope}/${name} : import bpmn-js`).toEqual([]);
        }
      }
      await checker.close();
      await expect(pageA.getByText('L’archive BPMN du TO-BE est téléchargée.')).toBeVisible();
      await screen(pageA, state, 'mission/exports (BPMN téléchargés)');
    });
  });

  // ------------------------------------------------------------------ Bilan
  test('Bilan : durée du scénario et écrans contrôlés', async () => {
    const elapsed = Date.now() - started;
    mkdirSync(dirname(RESULT_FILE), { recursive: true });
    writeFileSync(
      RESULT_FILE,
      JSON.stringify(
        {
          mode: LIVE ? 'live' : 'factice',
          elapsedSeconds: Math.round(elapsed / 1000),
          budgetSeconds: BUDGET_MS / 1000,
          durations: state.durations,
          screens: state.screens,
          missionId: state.missionId,
        },
        null,
        2,
      ),
    );
    test.info().annotations.push({
      type: 'durée',
      description: `${minutes(elapsed)} pour ${state.screens.length} écrans contrôlés`,
    });
    if (START <= 1) expect(elapsed, 'budget de 15 minutes du CDC').toBeLessThan(BUDGET_MS);
  });
});
