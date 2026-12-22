import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureScreens, totpCode } from './capture.js';

/**
 * Captures (WP-40) sur une application jouet servie en local : connexion avec double facteur, fiche
 * ouverte depuis sa liste, page refusée non capturée, aucune requête hors de l'application.
 * Exige Chromium (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` ou celui de Playwright).
 */
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
let server: Server;
let outside: Server;
let base = '';
let out = '';
let outsideHits = 0;

const listen = (s: Server): Promise<string> =>
  new Promise((resolve) => {
    s.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((s.address() as AddressInfo).port)}`);
    });
  });

beforeAll(async () => {
  outside = createServer((_req, res) => {
    outsideHits += 1;
    res.end();
  });
  const elsewhere = await listen(outside);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const session = /session=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
      const json = (status: number, body: unknown, cookie?: string): void => {
        res.writeHead(status, {
          'content-type': 'application/json',
          ...(cookie === undefined ? {} : { 'set-cookie': cookie }),
        });
        res.end(JSON.stringify(body));
      };
      const path = (req.url ?? '/').split('?')[0];
      if (path === '/api/auth/login') {
        json(200, { stage: 'totp_verify', csrfToken: 't' }, 'session=half; Path=/');
      } else if (path === '/api/auth/totp/verify') {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { code: string };
        const valid = [0, -30_000].some((d) => body.code === totpCode(SECRET, Date.now() + d));
        if (valid) json(200, { csrfToken: 't' }, 'session=full; Path=/');
        else json(401, {});
      } else if (path === '/api/refused') {
        json(403, {});
      } else {
        const page: Record<string, string> = {
          '/dossiers': '<main><h1>Liste</h1><a href="/dossiers/1">Un</a></main>',
          '/dossiers/1': `<main><h1>Fiche</h1><img src="${elsewhere}/pixel" alt=""></main>`,
          '/interdit': '<main><h1>Interdit</h1><script>fetch("/api/refused")</script></main>',
          '/vide': '<main><h1>Liste vide</h1></main>',
        };
        const html = session === 'full' ? page[path ?? ''] : undefined;
        res.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html lang="fr"><body>${html ?? ''}</body></html>`);
      }
    });
  });
  base = await listen(server);
  out = await mkdtemp(join(tmpdir(), 'wp40-shots-'));
});

afterAll(async () => {
  server.close();
  outside.close();
  await rm(out, { recursive: true, force: true });
});

describe('captures automatiques des écrans', () => {
  it('photographie les écrans accessibles et dit pourquoi les autres manquent', async () => {
    const result = await captureScreens({
      baseUrl: base,
      outDir: out,
      executablePath: process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'],
      timeoutMs: 5_000,
      accounts: { chef: { email: 'a@exemple.test', password: 'x', totpSecret: SECRET } },
      shots: [
        { code: 'SCR-1', role: 'chef', route: '/dossiers', listRoute: null },
        { code: 'SCR-2', role: 'chef', route: '/dossiers/[id]', listRoute: '/dossiers' },
        { code: 'SCR-3', role: 'chef', route: '/interdit', listRoute: null },
        { code: 'SCR-4', role: 'chef', route: '/vide/[id]', listRoute: '/vide' },
        { code: 'SCR-1', role: 'autre', route: '/dossiers', listRoute: null },
      ],
    });
    expect(result.captured).toEqual(['chef/SCR-1', 'chef/SCR-2']);
    expect(result.missed).toEqual([
      { key: 'chef/SCR-3', reason: 'PAGE_REFUSED' },
      { key: 'chef/SCR-4', reason: 'NO_RECORD' },
      { key: 'autre/SCR-1', reason: 'NO_ACCOUNT' },
    ]);
    const png = await readFile(join(out, 'chef', 'SCR-2.png'));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    // L'image tierce de la fiche n'a pas été demandée.
    expect(outsideHits).toBe(0);
  }, 60_000);
});
