import { createHmac } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { captureKey, type CaptureShot } from '@processia/appgen';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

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

export type CaptureFailure = 'NO_ACCOUNT' | 'LOGIN_FAILED' | 'NO_RECORD' | 'PAGE_REFUSED';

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
    locale: 'fr-FR',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === origin || url.protocol === 'data:' ? route.continue() : route.abort();
  });
  return context;
}

/** Charge l'écran ; `false` si la connexion est redemandée ou si l'API refuse les données. */
async function visit(page: Page, url: string, timeout: number): Promise<boolean> {
  let refused = false;
  const onResponse = (response: { url(): string; status(): number }): void => {
    if (new URL(response.url()).pathname.startsWith('/api/') && response.status() >= 400) {
      refused = true;
    }
  };
  page.on('response', onResponse);
  try {
    const response = await page.goto(url, { waitUntil: 'networkidle', timeout });
    await page.locator('h1').first().waitFor({ timeout });
    return (
      !refused &&
      (response === null || response.status() < 400) &&
      !new URL(page.url()).pathname.startsWith('/connexion')
    );
  } catch {
    return false;
  } finally {
    page.off('response', onResponse);
  }
}

async function shoot(
  page: Page,
  shot: CaptureShot,
  options: CaptureOptions,
): Promise<CaptureFailure | null> {
  const timeout = options.timeoutMs ?? 15_000;
  const url = (path: string): string => new URL(path, options.baseUrl).href;
  if (shot.listRoute === null) {
    if (!(await visit(page, url(shot.route), timeout))) return 'PAGE_REFUSED';
  } else {
    if (!(await visit(page, url(shot.listRoute), timeout))) return 'PAGE_REFUSED';
    const href = await page
      .locator(`main a[href^="${shot.listRoute}/"]`)
      .first()
      .getAttribute('href', { timeout: 3_000 })
      .catch(() => null);
    if (href === null) return 'NO_RECORD';
    if (!(await visit(page, url(href), timeout))) return 'PAGE_REFUSED';
  }
  await mkdir(join(options.outDir, shot.role), { recursive: true });
  // Page entière, bornée : une longue liste n'apporte rien au guide au-delà des premières lignes.
  const height = await page.evaluate<number>('document.documentElement.scrollHeight');
  const width = page.viewportSize()?.width ?? 1280;
  await page.screenshot({
    path: join(options.outDir, shot.role, `${shot.code}.png`),
    fullPage: true,
    clip: { x: 0, y: 0, width, height: Math.min(height, CAPTURE_MAX_HEIGHT) },
    animations: 'disabled',
  });
  return null;
}

/** Hauteur maximale d'une capture, en pixels. */
const CAPTURE_MAX_HEIGHT = 1600;

export async function captureScreens(options: CaptureOptions): Promise<CaptureResult> {
  await mkdir(options.outDir, { recursive: true });
  const browser = await chromium.launch(
    options.executablePath === undefined ? {} : { executablePath: options.executablePath },
  );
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
