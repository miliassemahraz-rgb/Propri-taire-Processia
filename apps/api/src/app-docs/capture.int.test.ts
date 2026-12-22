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
const requested: string[] = [];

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
      requested.push(path ?? '');
      if (path === '/lent') return; // jamais de réponse
      if (path === '/api/ping') {
        json(200, {});
      } else if (path === '/api/auth/login') {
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
          // Le lien « nouveau » précède les enregistrements, qui arrivent après le chargement.
          '/dossiers':
            '<main><h1>Liste</h1><a href="/dossiers/nouveau">Nouveau</a><a href="/dossiers/export/csv">Export</a><ul id="l"></ul></main>' +
            '<script>setTimeout(() => { document.getElementById("l").innerHTML = \'<li><a href="/dossiers/1">Un</a></li>\' }, 300)</script>',
          // <main> est là dès le HTML : le titre et les données n'arrivent qu'ensuite.
          '/differe':
            '<main id="m"></main><script>setTimeout(() => { document.getElementById("m").innerHTML = "<h1>Différé</h1><p role=status>Chargement en cours</p>" }, 1200);' +
            'setTimeout(() => { document.getElementById("m").innerHTML = "<h1>Différé</h1><div style=height:1400px>Données</div>" }, 3500)</script>',
          '/sans-titre': '<main><p>Coquille</p></main>',
          '/en-attente': '<main><h1>Liste</h1><p role="status">Chargement en cours</p></main>',
          '/dossiers/nouveau': '<main><h1>Nouveau dossier</h1></main>',
          '/dossiers/1/modifier': '<main><h1>Modifier</h1></main>',
          // Page qui interroge le serveur en continu : le réseau n'est jamais au repos.
          '/suivi':
            '<main><h1>Suivi</h1></main><script>setInterval(() => fetch("/api/ping"), 100)</script>',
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
  server.closeAllConnections();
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
        { code: 'SCR-1', role: 'chef', route: '/dossiers', reserved: [] },
        { code: 'SCR-2', role: 'chef', route: '/dossiers/[id]', reserved: ['nouveau', 'export'] },
        { code: 'SCR-6', role: 'chef', route: '/dossiers/[id]/modifier', reserved: ['nouveau'] },
        { code: 'SCR-7', role: 'chef', route: '/suivi', reserved: [] },
        { code: 'SCR-3', role: 'chef', route: '/interdit', reserved: [] },
        { code: 'SCR-4', role: 'chef', route: '/vide/[id]', reserved: [] },
        { code: 'SCR-8', role: 'chef', route: '/lent', reserved: [] },
        { code: 'SCR-9', role: 'chef', route: '/differe', reserved: [] },
        { code: 'SCR-10', role: 'chef', route: '/sans-titre', reserved: [] },
        { code: 'SCR-11', role: 'chef', route: '/en-attente', reserved: [] },
        { code: 'SCR-1', role: 'autre', route: '/dossiers', reserved: [] },
      ],
    });
    expect(result.captured).toEqual([
      'chef/SCR-1',
      'chef/SCR-2',
      'chef/SCR-6',
      'chef/SCR-7',
      'chef/SCR-9',
    ]);
    expect(result.missed).toEqual([
      { key: 'chef/SCR-3', reason: 'PAGE_REFUSED' },
      { key: 'chef/SCR-4', reason: 'NO_RECORD' },
      { key: 'chef/SCR-8', reason: 'PAGE_TIMEOUT' },
      { key: 'chef/SCR-10', reason: 'PAGE_TIMEOUT' },
      { key: 'chef/SCR-11', reason: 'PAGE_TIMEOUT' },
      { key: 'autre/SCR-1', reason: 'NO_ACCOUNT' },
    ]);
    // L'enregistrement ouvert est bien une fiche, jamais le formulaire de création ; la fiche est
    // ouverte avant sa sous-page.
    expect(requested).not.toContain('/dossiers/nouveau');
    expect(requested.indexOf('/dossiers/1/modifier')).toBeGreaterThan(
      requested.indexOf('/dossiers/1'),
    );
    // La page différée est photographiée avec ses données (hauteur lue dans l'en-tête PNG).
    const late = await readFile(join(out, 'chef', 'SCR-9.png'));
    expect(late.readUInt32BE(20)).toBeGreaterThan(1_400);
    const png = await readFile(join(out, 'chef', 'SCR-2.png'));
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    // L'image tierce de la fiche n'a pas été demandée.
    expect(outsideHits).toBe(0);
  }, 90_000);
});
