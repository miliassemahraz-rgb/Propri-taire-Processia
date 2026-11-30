import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  cspViolations,
  expectNoSeriousViolations,
  loginAnyState,
  watchCsp,
} from '../tests/support.js';

/** Exécution réelle (`pnpm acceptance:live`) : le fournisseur IA est celui du client, pas le factice. */
export const LIVE = process.env['ACCEPTANCE_LIVE'] === '1';

export const EDITOR_NAME = 'Description du métier du client';
export const PASSWORD = 'Un-mot-de-passe-solide-2026!';
export const BUDGET_MS = 15 * 60_000;

export type Who = 'admin' | 'manager' | 'A' | 'B' | 'V';

export interface Person {
  email: string;
  name: string;
  role: string;
}

/** État partagé entre les étapes, sauvegardé après chacune pour pouvoir reprendre une exécution. */
export interface AcceptanceState {
  run: string;
  clientName: string;
  missionName: string;
  missionId: string;
  people: Record<Exclude<Who, 'admin'>, Person>;
  /** Libellés des hypothèses laissées sans décision à la fin de l'analyse. */
  undecided: string[];
  chain: { a: string; b: string; c: string } | null;
  leaf: string;
  alternative: string;
  asIsVersion: number;
  toBeVersion: number;
  durations: Record<string, number>;
  screens: string[];
}

// Hors de `test-results/`, que Playwright vide à chaque exécution.
const dir = fileURLToPath(new URL('../acceptance-results/', import.meta.url));
export const STATE_FILE = `${dir}acceptance-state.json`;
export const RESULT_FILE = `${dir}acceptance-increment-1.json`;

export function freshState(): AcceptanceState {
  const run = Date.now().toString(36);
  const person = (key: string, name: string, role: string): Person => ({
    email: `acc-${run}-${key}@processia.local`,
    name,
    role,
  });
  return {
    run,
    clientName: `Cabinet pilote ${run}`,
    missionName: `Acceptation incrément 1 (${run})`,
    missionId: '',
    people: {
      manager: person('resp', 'Marie Responsable', 'Responsable de mission'),
      A: person('a', 'Alice Consultante', 'Consultant'),
      B: person('b', 'Bruno Consultant', 'Consultant'),
      V: person('v', 'Valérie Validatrice', 'Validateur client'),
    },
    undecided: [],
    chain: null,
    leaf: '',
    alternative: '',
    asIsVersion: 0,
    toBeVersion: 0,
    durations: {},
    screens: [],
  };
}

export function loadState(): AcceptanceState | null {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as AcceptanceState;
  } catch {
    return null;
  }
}

export function saveState(state: AcceptanceState): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/** Contextes et pages ouverts pendant tout le scénario : une session par personne. */
export class Sessions {
  private readonly contexts = new Map<Who, BrowserContext>();
  private readonly pages = new Map<Who, Page>();

  constructor(
    private readonly browser: Browser,
    private readonly state: () => AcceptanceState,
    private readonly adminEmail: string,
  ) {}

  email(who: Who): string {
    return who === 'admin' ? this.adminEmail : this.state().people[who].email;
  }

  /** Nouveau contexte (surveillé pour la CSP) sans connexion. */
  async fresh(): Promise<{ context: BrowserContext; page: Page }> {
    const context = await this.browser.newContext({ viewport: { width: 1440, height: 1100 } });
    await watchCsp(context);
    return { context, page: await context.newPage() };
  }

  adopt(who: Who, context: BrowserContext, page: Page): void {
    this.contexts.set(who, context);
    this.pages.set(who, page);
  }

  /** Page de la personne, connectée (une reprise d'exécution se reconnecte avec le code de l'outil `dev:totp`). */
  async page(who: Who): Promise<Page> {
    const existing = this.pages.get(who);
    if (existing !== undefined && !existing.isClosed()) return existing;
    const { context, page } = await this.fresh();
    await loginAnyState(page, this.email(who), who === 'admin' ? undefined : PASSWORD);
    this.adopt(who, context, page);
    return page;
  }

  async closeAll(): Promise<void> {
    for (const context of this.contexts.values()) await context.close().catch(() => undefined);
    this.contexts.clear();
    this.pages.clear();
  }
}

/** Jeton CSRF de la session de la page. */
export async function csrf(page: Page): Promise<Record<string, string>> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrfToken: string };
  return { 'x-csrf-token': me.csrfToken };
}

/** Colle un texte dans l'éditeur de description (un seul événement de collage). */
export async function paste(page: Page, text: string): Promise<void> {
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

export async function waitRun(page: Page, missionId: string, runId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const run = (await (
          await page.request.get(`/api/missions/${missionId}/runs/${runId}`)
        ).json()) as { status: string };
        if (run.status === 'failed') throw new Error(`Exécution ${runId} en échec.`);
        return run.status;
      },
      { timeout: 240_000, intervals: [500, 1000, 2000] },
    )
    .toBe('succeeded');
}

/**
 * Contrôle d'un écran du parcours : axe-core sans violation `serious` ou `critical`, aucune
 * violation de la CSP de production. L'écran est consigné dans le rapport.
 */
export async function screen(page: Page, state: AcceptanceState, label: string): Promise<void> {
  await expectNoSeriousViolations(page);
  expect(await cspViolations(page), `CSP : ${label}`).toEqual([]);
  if (!state.screens.includes(label)) state.screens.push(label);
}

export function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)} min`;
}
