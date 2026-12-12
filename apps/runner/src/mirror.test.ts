import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMirror } from './mirror.js';

const servers: Server[] = [];

function listen(server: Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

/** Amont simulé : deux paquets, dont l'un déclare une dépendance. */
async function upstream(): Promise<{ url: string; hits: string[] }> {
  const hits: string[] = [];
  const url = await listen(
    createServer((req, res) => {
      hits.push(req.url ?? '');
      const path = decodeURIComponent(req.url ?? '');
      if (path === '/main') {
        res.end(
          JSON.stringify({
            name: 'main',
            versions: {
              '1.0.0': {
                dependencies: { dep: '^1' },
                peerDependencies: { peer: '*' },
                dist: { tarball: 'https://registry.npmjs.org/main/-/main-1.0.0.tgz' },
              },
            },
          }),
        );
      } else if (
        path === '/dep' ||
        path === '/@scope/pkg' ||
        path === '/other' ||
        path === '/peer'
      ) {
        res.end(
          JSON.stringify({
            name: path.slice(1),
            versions: {
              '1.0.0': { dist: { tarball: `https://registry.npmjs.org${path}/-/x-1.0.0.tgz` } },
            },
          }),
        );
      } else if (path.endsWith('.tgz')) {
        res.end(Buffer.from('tarball-bytes'));
      } else {
        res.writeHead(404).end('{}');
      }
    }),
  );
  return { url, hits };
}

async function mirrorOver(allowed: string[]): Promise<{ base: string; hits: string[] }> {
  const up = await upstream();
  const base = await listen(createMirror({ upstream: up.url, allowed }));
  return { base, hits: up.hits };
}

describe('miroir npm en liste blanche', () => {
  it('sert un paquet autorisé et réécrit l’adresse des archives vers lui-même', async () => {
    const { base } = await mirrorOver(['main']);
    const response = await fetch(`${base}/main`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      versions: Record<string, { dist: { tarball: string } }>;
    };
    const host = new URL(base).host;
    expect(body.versions['1.0.0']?.dist.tarball).toBe(`http://${host}/main/-/main-1.0.0.tgz`);
  });

  it('refuse un paquet hors liste sans interroger l’amont', async () => {
    const { base, hits } = await mirrorOver(['main']);
    const response = await fetch(`${base}/other`);
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toContain('other');
    expect((await fetch(`${base}/other/-/other-1.0.0.tgz`)).status).toBe(403);
    // Seules les métadonnées des paquets autorisés ont été lues pour décider.
    expect(hits.every((hit) => hit === '/main' || hit === '/dep' || hit === '/peer')).toBe(true);
  });

  it('admet l’archive d’une dépendance transitive demandée sans lire les métadonnées du parent', async () => {
    const { base } = await mirrorOver(['main']);
    // Installation depuis un fichier de verrouillage : aucune métadonnée lue avant l'archive.
    expect((await fetch(`${base}/dep/-/x-1.0.0.tgz`)).status).toBe(200);
    expect((await fetch(`${base}/peer/-/x-1.0.0.tgz`)).status).toBe(200);
    expect((await fetch(`${base}/other/-/other-1.0.0.tgz`)).status).toBe(403);
  });

  it('admet les dépendances déclarées par un paquet autorisé', async () => {
    const { base } = await mirrorOver(['main']);
    expect((await fetch(`${base}/dep`)).status).toBe(200);
    expect((await fetch(`${base}/peer`)).status).toBe(200);
    expect((await fetch(`${base}/other`)).status).toBe(403);
  });

  it('sert les archives des seuls paquets autorisés', async () => {
    const { base } = await mirrorOver(['main']);
    const ok = await fetch(`${base}/main/-/main-1.0.0.tgz`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('tarball-bytes');
    expect((await fetch(`${base}/other/-/other-1.0.0.tgz`)).status).toBe(403);
    expect((await fetch(`${base}/main/-/..%2f..%2fetc%2fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/main/-/script.sh`)).status).toBe(404);
  });

  it('gère les paquets à portée, encodés ou non', async () => {
    const { base } = await mirrorOver(['@scope/pkg']);
    expect((await fetch(`${base}/@scope%2fpkg`)).status).toBe(200);
    expect((await fetch(`${base}/@scope/pkg`)).status).toBe(200);
    expect((await fetch(`${base}/@scope/other`)).status).toBe(403);
  });

  it('est en lecture seule', async () => {
    const { base, hits } = await mirrorOver(['main']);
    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
      expect((await fetch(`${base}/main`, { method })).status).toBe(405);
    }
    expect(hits).toEqual([]);
  });

  it('refuse les noms invalides et répond au ping', async () => {
    const { base } = await mirrorOver(['main']);
    expect((await fetch(`${base}/-/ping`)).status).toBe(200);
    expect((await fetch(`${base}/..%2fmain`)).status).toBe(404);
    expect(
      (await fetch(`${base}/-/npm/v1/security/advisories/bulk`, { method: 'POST' })).status,
    ).toBe(405);
    expect((await fetch(`${base}/-/whoami`)).status).toBe(404);
  });

  it('répond 502 quand l’amont est indisponible', async () => {
    const base = await listen(createMirror({ upstream: 'http://127.0.0.1:1', allowed: ['main'] }));
    expect((await fetch(`${base}/main`)).status).toBe(502);
  });
});
