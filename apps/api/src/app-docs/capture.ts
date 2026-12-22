import { createHmac } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { captureKey, type CaptureShot } from '@processia/appgen';
import { chromium, errors, type Browser, type BrowserContext, type Page } from 'playwright-core';

/**
 * Captures automatiques des écrans (WP-40, ADR 0058) : un navigateur ouvre une application de
 * recette déjà démarrée (données fictives), se connecte avec un compte par rôle et photographie
 * chaque écran de son guide. Exécuté par la commande `capture-docs`, jamais par l'API
 * ni par le worker : le code écrit par l'IA ne s'exécute pas chez eux. Le navigateur ne peut
 * joindre que l'application visée.
 */
export interface CaptureAccount {
  email: string;
  password: string;
  /** Secret TOTP (base32) du compte ; absent et non encore associé : voir `allowTotpEnrolment`. */
  totpSecret?: string;
}

export interface CaptureOptions {
  baseUrl: string;
  shots: readonly CaptureShot[];
  /** Comptes par clé de rôle. */
  accounts: Readonly<Record<string, CaptureAccount>>;
  outDir: string;
  executablePath?: string | undefined;
  /** Associe le double facteur d'un compte neuf (modifie le compte : application jetable). */
  allowTotpEnrolment?: boolean;
  /** Délai maximal par page, en millisecondes. */
  timeoutMs?: number;
}

export type CaptureFailure =
  'NO_ACCOUNT' | 'LOGIN_FAILED' | 'NO_RECORD' | 'PAGE_REFUSED' | 'PAGE_TIMEOUT';

export interface CaptureResult {
  captured: string[];
  missed: { key: string; reason: CaptureFailure }[];
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Code TOTP à 6 chiffres (RFC 6238). */
export function totpCode(secret: string, atMs: number): string {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of secret.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = ((value << 5) | BASE32.indexOf(char)) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Ouvre une session par l'API de l'application ; les cookies restent dans le contexte. */
async function login(
  context: BrowserContext,
  account: CaptureAccount,
  options: CaptureOptions,
): Promise<boolean> {
  const call = async (path: string, csrf: string | null, data: unknown) => {
    const response = await context.request.post(new URL(`/api${path}`, options.baseUrl).href, {
      data,
      ...(csrf === null ? {} : { headers: { 'x-csrf-token': csrf } }),
    });
    if (!response.ok()) return null;
    return (await response.json()) as { stage?: string; csrfToken?: string; secret?: string };
  };
  const first = await call('/auth/login', null, {
    email: account.email,
    password: account.password,
  });
  if (first === null) return false;
  const csrf = first.csrfToken ?? '';
  if (first.stage === 'totp_verify') {
    if (account.totpSecret === undefined) return false;
    const code = totpCode(account.totpSecret, Date.now());
    return (await call('/auth/totp/verify', csrf, { code })) !== null;
  }
  if (first.stage === 'totp_enrol') {
    if (options.allowTotpEnrolment !== true) return false;
    const enrol = await call('/auth/totp/enrol', csrf, {});
    if (enrol?.secret === undefined) return false;
    const code = totpCode(enrol.secret, Date.now());
    if ((await call('/auth/totp/enrol/confirm', csrf, { code })) === null) return false;
    // Retenu dans le compte fourni : sans lui, ce compte ne pourrait plus se reconnecter.
    account.totpSecret = enrol.secret;
    return true;
  }
  return true;
}

async function openContext(browser: Browser, baseUrl: string): Promise<BrowserContext> {
  const origin = new URL(baseUrl).origin;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    // Dates, nombres et heures comme chez le client : pas de « mm/dd/yyyy » dans les guides.
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === origin || url.protocol === 'data:' ? route.continue() : route.abort();
  });
  return context;
}

/** Attente du réseau après le chargement : au mieux, une page qui interroge le serveur en continu. */
const SETTLE_MS = 2_000;
/** Attente du lien d'un enregistrement, une fois sa liste affichée. */
const RECORD_MS = 3_000;

/**
 * Indicateurs de chargement : tant qu'il en reste un de visible, l'écran n'est pas prêt. Pas de
 * `role="status"` : un message d'information permanent le porte aussi (`Message` du squelette).
 */
const BUSY = 'main [data-loading], main [aria-busy="true"]';

/**
 * Charge l'écran et attend son titre puis la fin de ses chargements. `PAGE_TIMEOUT` : pas de titre,
 * ou chargement toujours affiché, à l'échéance du délai ; `PAGE_REFUSED` : la connexion est
 * redemandée ou l'API refuse les données.
 */
async function visit(page: Page, url: string, timeout: number): Promise<CaptureFailure | null> {
  let refused = false;
  const onResponse = (response: { url(): string; status(): number }): void => {
    if (new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400) {
      refused = true;
    }
  };
  page.on('response', onResponse);
  try {
    const response = await page.goto(url, { waitUntil: 'load', timeout });
    if (response !== null && response.status() >= 400) return 'PAGE_REFUSED';
    // `<main>` est souvent dans le HTML initial : seul le titre dit que l'écran est rendu.
    await page.locator('main h1').first().waitFor({ state: 'visible', timeout });
    await page
      .waitForLoadState('networkidle', { timeout: Math.min(SETTLE_MS, timeout) })
      .catch(() => undefined);
    // Une erreur affichée à la place des données n'a pas à attendre.
    if (!refused) {
      await page.locator(BUSY).filter({ visible: true }).first().waitFor({
        state: 'hidden',
        timeout,
      });
    }
    return refused || new URL(page.url()).pathname.startsWith('/connexion') ? 'PAGE_REFUSED' : null;
  } catch (error) {
    return !refused && error instanceof errors.TimeoutError ? 'PAGE_TIMEOUT' : 'PAGE_REFUSED';
  } finally {
    page.off('response', onResponse);
  }
}

/** Premier lien de la page vers un enregistrement de la liste `at` ; `null` s'il n'en vient aucun. */
async function findRecord(
  page: Page,
  at: string,
  reserved: readonly string[],
): Promise<string | null> {
  const record = new RegExp(`^${at.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)$`);
  const deadline = Date.now() + RECORD_MS;
  for (;;) {
    const hrefs = await page
      .locator('main a[href]')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
    for (const href of hrefs) {
      const target = new URL(href, page.url());
      if (target.origin !== new URL(page.url()).origin) continue;
      const id = record.exec(target.pathname)?.[1];
      if (id !== undefined && !reserved.includes(id)) return target.pathname;
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(100);
  }
}

/**
 * Ouvre l'écran d'une route : chaque identifiant (`[id]`) est pris dans la liste qui le précède, la
 * fiche est chargée avant ses sous-pages.
 */
async function open(
  page: Page,
  shot: CaptureShot,
  options: CaptureOptions,
): Promise<CaptureFailure | null> {
  const timeout = options.timeoutMs ?? 15_000;
  const load = (path: string) => visit(page, new URL(path, options.baseUrl).href, timeout);
  let at = '';
  let loaded: string | null = null;
  for (const segment of shot.route.split('/').filter((s) => s !== '')) {
    if (!segment.startsWith('[')) {
      at = `${at}/${segment}`;
      continue;
    }
    if (loaded !== at) {
      const failure = await load(at || '/');
      if (failure !== null) return failure;
    }
    const record = await findRecord(page, at, shot.reserved);
    if (record === null) return 'NO_RECORD';
    at = record;
    const failure = await load(at);
    if (failure !== null) return failure;
    loaded = at;
  }
  return loaded === at ? null : load(at || '/');
}

async function shoot(
  page: Page,
  shot: CaptureShot,
  options: CaptureOptions,
): Promise<CaptureFailure | null> {
  const failure = await open(page, shot, options);
  if (failure !== null) return failure;
  await mkdir(join(options.outDir, shot.role), { recursive: true });
  // Fenêtre visible seulement : une longue liste en pleine page devient illisible dans le guide.
  // L'écran de saisie montre son formulaire : s'il commence dans la moitié basse de la fenêtre
  // (sous une liste), il est amené en haut. Texte évalué dans la page : pas de types du DOM ici.
  if (shot.form === true) {
    await page.evaluate(`(() => {
      const form = document.querySelector('main form');
      if (form !== null && form.getBoundingClientRect().top > window.innerHeight / 2) {
        form.scrollIntoView({ block: 'start' });
      }
    })()`);
  }
  await page.screenshot({
    path: join(options.outDir, shot.role, `${shot.code}.png`),
    fullPage: false,
    animations: 'disabled',
  });
  return null;
}

export async function captureScreens(options: CaptureOptions): Promise<CaptureResult> {
  await mkdir(options.outDir, { recursive: true });
  const browser = await chromium.launch({
    ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
    // Champs de date en « jj/mm/aaaa » : Chromium les dessine selon la langue de son processus,
    // que la langue du contexte ne change pas.
    args: ['--lang=fr-FR'],
    env: { ...process.env, LANG: 'fr_FR.UTF-8', LANGUAGE: 'fr' },
  });
  const sessions = new Map<string, Page | null>();
  const session = async (role: string): Promise<Page | null> => {
    const known = sessions.get(role);
    if (known !== undefined) return known;
    const account = options.accounts[role];
    let page: Page | null = null;
    if (account !== undefined) {
      const context = await openContext(browser, options.baseUrl);
      if (await login(context, account, options)) page = await context.newPage();
    }
    sessions.set(role, page);
    return page;
  };
  const result: CaptureResult = { captured: [], missed: [] };
  try {
    for (const shot of options.shots) {
      const key = captureKey(shot.role, shot.code);
      let reason: CaptureFailure | null = 'NO_ACCOUNT';
      if (options.accounts[shot.role] !== undefined) {
        const page = await session(shot.role);
        reason = page === null ? 'LOGIN_FAILED' : await shoot(page, shot, options);
      }
      if (reason === null) result.captured.push(key);
      else result.missed.push({ key, reason });
    }
  } finally {
    await browser.close();
  }
  return result;
}
