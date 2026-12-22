import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HEALTH_PATH,
  VERSION_HEADER,
  configFromEnv,
  createRegistryLookup,
  createRouter,
  decideRoute,
  extractCaseId,
  matchVersion,
  registryQuery,
  type RouterConfig,
} from './router.js';

const ID_OLD = '0197c7a0-1111-7a1b-8c2d-0123456789ab';
const ID_NEW = '0197c7a0-2222-7a1b-8c2d-0123456789ab';
const ID_UNKNOWN = '0197c7a0-3333-7a1b-8c2d-0123456789ab';

const config: RouterConfig = {
  upstreams: { '1.0.0': 'http://old.test:53000', '2.0.0': 'http://new.test:53000' },
  defaultVersion: '2.0.0',
  cookieName: 'processia_app_version',
  cookieSecure: false,
};

const registry: Record<string, string> = { [ID_OLD]: '1.0.0', [ID_NEW]: '2.0.0' };
const lookup = (id: string): Promise<string | null> => Promise.resolve(registry[id] ?? null);

describe('extractCaseId', () => {
  it('lit le premier UUID du chemin, sinon un paramètre de requête', () => {
    expect(extractCaseId(`/dossiers/${ID_OLD}`)).toBe(ID_OLD);
    expect(extractCaseId(`/api/files/${ID_OLD}/documents/${ID_NEW}?x=1`)).toBe(ID_OLD);
    expect(extractCaseId(`/documents?dossier=${ID_NEW}`)).toBe(ID_NEW);
    expect(extractCaseId(`/documents?q=abc${ID_NEW}`)).toBeNull();
    expect(extractCaseId('/dossiers')).toBeNull();
    expect(extractCaseId(`/dossiers/${ID_OLD.toUpperCase()}`)).toBe(ID_OLD);
  });
});

describe('matchVersion', () => {
  const versions = ['1.0.0', '2.0.0'];
  it('exacte, par majeur ou majeur.mineur, jamais ambiguë', () => {
    expect(matchVersion('1.0.0', versions)).toBe('1.0.0');
    expect(matchVersion('1', versions)).toBe('1.0.0');
    expect(matchVersion('2.0', versions)).toBe('2.0.0');
    expect(matchVersion('3', versions)).toBeNull();
    expect(matchVersion('1.x', versions)).toBeNull();
    expect(matchVersion('1', ['1.0.0', '1.1.0'])).toBeNull();
    expect(matchVersion("1'; --", versions)).toBeNull();
  });
});

describe('decideRoute', () => {
  const html = { accept: 'text/html,application/xhtml+xml' };

  it('route un dossier vers sa version d’après le registre', async () => {
    expect(
      await decideRoute({ url: `/dossiers/${ID_OLD}`, headers: html }, config, lookup),
    ).toMatchObject({
      version: '1.0.0',
      reason: 'registry',
      persist: true,
    });
    expect(
      await decideRoute({ url: `/dossiers/${ID_NEW}`, headers: html }, config, lookup),
    ).toMatchObject({
      version: '2.0.0',
      reason: 'registry',
    });
  });

  it('un dossier inconnu du registre, la liste et la création vont à la version la plus récente', async () => {
    expect(
      await decideRoute({ url: `/dossiers/${ID_UNKNOWN}`, headers: html }, config, lookup),
    ).toMatchObject({
      version: '2.0.0',
      reason: 'default',
    });
    expect(await decideRoute({ url: '/dossiers', headers: html }, config, lookup)).toMatchObject({
      version: '2.0.0',
      persist: true,
    });
    expect(
      await decideRoute(
        { url: '/api/dossiers', headers: { accept: 'application/json' } },
        config,
        lookup,
      ),
    ).toMatchObject({ version: '2.0.0', persist: false });
  });

  it('un UUID qui n’est pas un dossier garde la version de la page (cookie) et ne réécrit pas le cookie', async () => {
    const decision = await decideRoute(
      {
        url: `/api/documents/${ID_UNKNOWN}`,
        headers: { cookie: 'processia_app_version=1.0.0', accept: 'application/json' },
      },
      config,
      lookup,
    );
    expect(decision).toMatchObject({ version: '1.0.0', reason: 'cookie', persist: false });
    const nav = await decideRoute(
      {
        url: `/documents/${ID_UNKNOWN}`,
        headers: { cookie: 'processia_app_version=1.0.0', accept: 'text/html' },
      },
      config,
      lookup,
    );
    expect(nav).toMatchObject({ version: '1.0.0', persist: false });
  });

  it('les ressources (scripts, appels d’API) suivent la version de la page ouverte (cookie)', async () => {
    const withCookie = { cookie: 'a=b; processia_app_version=1.0.0', accept: '*/*' };
    expect(
      await decideRoute({ url: '/_next/static/app.js', headers: withCookie }, config, lookup),
    ).toMatchObject({
      version: '1.0.0',
      reason: 'cookie',
    });
    const forged = { cookie: 'processia_app_version=9.9.9', accept: '*/*' };
    expect(
      (await decideRoute({ url: '/_next/static/app.js', headers: forged }, config, lookup)).version,
    ).toBe('2.0.0');
  });

  it('une navigation côté client entre deux versions devient une vraie navigation', async () => {
    const decision = await decideRoute(
      {
        url: `/dossiers/${ID_OLD}?_rsc=1`,
        headers: { rsc: '1', cookie: 'processia_app_version=2.0.0' },
      },
      config,
      lookup,
    );
    expect(decision).toMatchObject({ version: '1.0.0', hardNavigate: true });
    const same = await decideRoute(
      {
        url: `/dossiers/${ID_NEW}?_rsc=1`,
        headers: { rsc: '1', cookie: 'processia_app_version=2.0.0' },
      },
      config,
      lookup,
    );
    expect(same.hardNavigate).toBe(false);
  });
});

describe('registre', () => {
  it('valide les identifiants SQL et met en cache', async () => {
    expect(registryQuery(['client_files', 'cases'], 'app_version')).toContain('UNION ALL');
    expect(() => registryQuery(['x"; drop table y; --'], 'app_version')).toThrow();
    expect(() => registryQuery(['cases'], 'a b')).toThrow();
    let calls = 0;
    let clock = 0;
    const pool = {
      query: () => {
        calls += 1;
        return Promise.resolve({ rows: [{ v: '1' }] });
      },
    };
    const find = createRegistryLookup(pool, ['cases'], 'app_version', () => clock, 1000);
    expect(await find(ID_OLD)).toBe('1');
    expect(await find(ID_OLD)).toBe('1');
    expect(calls).toBe(1);
    clock = 5000;
    await find(ID_OLD);
    expect(calls).toBe(2);
  });

  it('lit la configuration, ignore une version retirée et refuse une version par défaut absente', () => {
    const base = {
      ROUTER_UPSTREAMS: JSON.stringify({ '1.0.0': '', '2.0.0': 'http://web:53000' }),
      ROUTER_DEFAULT_VERSION: '2.0.0',
      ROUTER_REGISTRY_TABLES: 'client_files,cases',
    };
    const parsed = configFromEnv(base);
    expect(Object.keys(parsed.config.upstreams)).toEqual(['2.0.0']);
    expect(parsed.tables).toEqual(['client_files', 'cases']);
    expect(() => configFromEnv({ ...base, ROUTER_DEFAULT_VERSION: '1.0.0' })).toThrow();
  });
});

describe('proxy', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))),
    );
  });

  async function listen(server: Server): Promise<number> {
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  }

  const upstream = (name: string): Server =>
    createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'session=abc; Path=/' });
        res.end(`${name}:${req.method}:${req.url}:${body}`);
      });
    });

  function get(
    port: number,
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
    body?: string,
  ): Promise<{
    status: number;
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }> {
    return new Promise((resolve, reject) => {
      const req = request({ port, host: '127.0.0.1', path, method, headers }, (res) => {
        let data = '';
        res.on('data', (c: Buffer) => (data += c.toString()));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }),
        );
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('route chaque dossier vers sa version, ouvre les nouveaux sur la plus récente, garde la session', async () => {
    const oldPort = await listen(upstream('v1'));
    const newPort = await listen(upstream('v2'));
    const live: RouterConfig = {
      ...config,
      upstreams: {
        '1.0.0': `http://127.0.0.1:${String(oldPort)}`,
        '2.0.0': `http://127.0.0.1:${String(newPort)}`,
      },
    };
    const port = await listen(createRouter({ config: live, lookup }));
    const html = { accept: 'text/html' };

    const old = await get(port, `/dossiers/${ID_OLD}`, html);
    expect(old.body).toBe(`v1:GET:/dossiers/${ID_OLD}:`);
    expect(old.headers[VERSION_HEADER]).toBe('1.0.0');
    const cookies = old.headers['set-cookie'] as string[];
    expect(cookies).toContain('session=abc; Path=/');
    expect(cookies.some((c) => c.startsWith('processia_app_version=1.0.0'))).toBe(true);

    const fresh = await get(port, '/dossiers/nouveau', html);
    expect(fresh.body).toBe('v2:GET:/dossiers/nouveau:');
    expect(fresh.headers[VERSION_HEADER]).toBe('2.0.0');

    const asset = await get(port, '/_next/static/x.js', { cookie: 'processia_app_version=1.0.0' });
    expect(asset.body.startsWith('v1:')).toBe(true);

    const post = await get(
      port,
      `/api/files/${ID_NEW}/close`,
      { accept: 'application/json' },
      'POST',
      '{"a":1}',
    );
    expect(post.body).toBe(`v2:POST:/api/files/${ID_NEW}/close:{"a":1}`);

    const cross = await get(port, `/dossiers/${ID_OLD}?_rsc=1`, {
      rsc: '1',
      cookie: 'processia_app_version=2.0.0',
    });
    expect(cross.headers['content-type']).toContain('text/html');
    expect(cross.body).not.toContain('v1');

    const health = await get(port, HEALTH_PATH);
    expect(JSON.parse(health.body)).toEqual({ ok: true, versions: ['1.0.0', '2.0.0'] });
  });

  it('une version qui ne répond pas donne 502 sans détail, un registre en panne retombe sur la plus récente', async () => {
    const newPort = await listen(upstream('v2'));
    const live: RouterConfig = {
      ...config,
      upstreams: { '1.0.0': 'http://127.0.0.1:9', '2.0.0': `http://127.0.0.1:${String(newPort)}` },
    };
    const logs: string[] = [];
    const port = await listen(
      createRouter({
        config: live,
        lookup: () => Promise.reject(new Error('base secrète indisponible')),
        log: (l) => logs.push(l),
      }),
    );
    const res = await get(port, `/dossiers/${ID_OLD}`, { accept: 'text/html' });
    expect(res.body.startsWith('v2:')).toBe(true);
    expect(logs).toEqual(['ROUTER_LOOKUP_FAILED']);
    const down = await listen(createRouter({ config: live, lookup }));
    const bad = await get(down, `/dossiers/${ID_OLD}`, { accept: 'text/html' });
    expect(bad.status).toBe(502);
    expect(bad.body).toBe('Service indisponible');
  });
});
