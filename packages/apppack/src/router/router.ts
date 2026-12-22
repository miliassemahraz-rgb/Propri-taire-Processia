import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/**
 * Aiguillage des versions parallèles (WP-39, ADR 0057). Proxy inverse sans dépendance (`node:http`)
 * livré dans le paquet : il route chaque requête vers la version de l'application qui traite le
 * dossier visé, d'après le registre des dossiers (colonne `app_version` des tables de dossiers) ;
 * les requêtes qui ne visent aucun dossier vont à la version la plus récente, donc les nouveaux
 * dossiers s'ouvrent sur N+1. Les données communes (utilisateurs, rôles, sessions, documents) sont
 * partagées par construction : les deux versions utilisent la même base et le même stockage, avec les
 * mêmes secrets, donc une seule connexion sert les deux.
 *
 * Aucun contenu de dossier ni identifiant n'est journalisé : l'aiguillage ne journalise que son
 * démarrage et les codes d'erreur.
 */

export const VERSION_HEADER = 'x-processia-app-version';
export const HEALTH_PATH = '/__router/health';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const UUID_EXACT = new RegExp(`^${UUID.source}$`, 'i');
const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

export interface RouterConfig {
  /** Version -> adresse du service web de cette version. */
  upstreams: Record<string, string>;
  /** Version qui reçoit les nouveaux dossiers (la plus récente). */
  defaultVersion: string;
  cookieName: string;
  /** Marque `Secure` le cookie d'aiguillage (HTTPS devant l'aiguillage). */
  cookieSecure: boolean;
}

/** Identifiant de dossier visé : premier UUID du chemin, sinon valeur de paramètre qui en est un. */
export function extractCaseId(url: string): string | null {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  const inPath = UUID.exec(path);
  if (inPath !== null) return inPath[0].toLowerCase();
  if (q === -1) return null;
  for (const [, value] of new URLSearchParams(url.slice(q + 1))) {
    if (UUID_EXACT.test(value)) return value.toLowerCase();
  }
  return null;
}

/**
 * Version qui correspond à l'étiquette d'un dossier : exacte, ou par numéro majeur (`1`) ou
 * majeur.mineur (`1.0`), car le code généré peut étiqueter par la version du modèle seule.
 */
export function matchVersion(tag: string, versions: readonly string[]): string | null {
  const clean = tag.trim();
  if (versions.includes(clean)) return clean;
  const parts = clean.split('.');
  if (parts.length > 2 || !parts.every((p) => /^\d{1,6}$/.test(p))) return null;
  const found = versions.filter((v) => v.split('.').slice(0, parts.length).join('.') === clean);
  return found.length === 1 ? (found[0] ?? null) : null;
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (header === undefined) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

export interface RouteDecision {
  version: string;
  reason: 'registry' | 'cookie' | 'default';
  /** Poser le cookie d'aiguillage (les requêtes suivantes, scripts et appels d'API, suivent la page). */
  persist: boolean;
  /** Navigation côté client (RSC) entre deux versions : le navigateur doit faire une vraie navigation. */
  hardNavigate: boolean;
}

export interface RouteRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

const header = (req: RouteRequest, name: string): string | undefined => {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const isNavigation = (req: RouteRequest): boolean =>
  header(req, 'sec-fetch-dest') === 'document' ||
  (header(req, 'accept') ?? '').includes('text/html');

/** Décision pure : testée sans réseau. `lookup` lit le registre (étiquette de version d'un dossier). */
export async function decideRoute(
  req: RouteRequest,
  config: RouterConfig,
  lookup: (caseId: string) => Promise<string | null>,
): Promise<RouteDecision> {
  const versions = Object.keys(config.upstreams);
  const cookie = readCookie(header(req, 'cookie'), config.cookieName);
  const fromCookie = cookie !== null && versions.includes(cookie) ? cookie : null;
  const id = extractCaseId(req.url);
  if (id !== null) {
    const tag = await lookup(id);
    const found = tag === null ? null : matchVersion(tag, versions);
    const current = fromCookie ?? config.defaultVersion;
    if (found === null) {
      // Un UUID qui n'est pas un dossier (document, utilisateur, affectation) : le registre ne répond
      // pas. La page ouverte garde sa version (cookie) ; le cookie n'est jamais réécrit.
      return {
        version: current,
        reason: fromCookie === null ? 'default' : 'cookie',
        persist: false,
        hardNavigate: false,
      };
    }
    return {
      version: found,
      reason: 'registry',
      persist: true,
      hardNavigate: header(req, 'rsc') !== undefined && found !== current,
    };
  }
  if (isNavigation(req)) {
    return {
      version: config.defaultVersion,
      reason: 'default',
      persist: true,
      hardNavigate: false,
    };
  }
  if (fromCookie !== null) {
    return { version: fromCookie, reason: 'cookie', persist: false, hardNavigate: false };
  }
  return { version: config.defaultVersion, reason: 'default', persist: false, hardNavigate: false };
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface RouterOptions {
  config: RouterConfig;
  lookup: (caseId: string) => Promise<string | null>;
  log?: (line: string) => void;
}

function cookieHeader(config: RouterConfig, version: string): string {
  return `${config.cookieName}=${encodeURIComponent(version)}; Path=/; HttpOnly; SameSite=Lax${config.cookieSecure ? '; Secure' : ''}`;
}

export function createRouter(options: RouterOptions): Server {
  const { config, lookup } = options;
  const log = options.log ?? (() => undefined);
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Service indisponible');
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '/';
    if (url === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, versions: Object.keys(config.upstreams) }));
      return;
    }
    let decision: RouteDecision;
    try {
      decision = await decideRoute({ url, headers: req.headers }, config, lookup);
    } catch {
      // Registre illisible : la version la plus récente reçoit la requête, jamais d'erreur au client.
      log('ROUTER_LOOKUP_FAILED');
      decision = {
        version: config.defaultVersion,
        reason: 'default',
        persist: false,
        hardNavigate: false,
      };
    }
    if (decision.hardNavigate) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        [VERSION_HEADER]: decision.version,
        'set-cookie': cookieHeader(config, decision.version),
      });
      res.end('<!doctype html><title></title>');
      return;
    }
    const target = new URL(config.upstreams[decision.version] ?? '');
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      headers[name] = value;
    }
    headers['x-forwarded-host'] = req.headers.host ?? '';
    headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';
    headers['host'] = target.host;
    const upstream = request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: url,
        headers,
      },
      (response) => {
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined || HOP_BY_HOP.has(name)) continue;
          out[name] = value;
        }
        out[VERSION_HEADER] = decision.version;
        if (decision.persist) {
          const existing = out['set-cookie'];
          const mine = cookieHeader(config, decision.version);
          out['set-cookie'] =
            existing === undefined
              ? mine
              : [...(Array.isArray(existing) ? existing : [existing]), mine];
        }
        res.writeHead(response.statusCode ?? 502, out);
        response.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Service indisponible');
    });
    req.pipe(upstream);
  }
}

// ------------------------------------------------------------------ registre PostgreSQL

interface PgPool {
  query(text: string, values?: unknown[]): Promise<{ rows: { v: string | null }[] }>;
  end(): Promise<void>;
}

/** Requête du registre : première étiquette trouvée parmi les tables de dossiers. Tables validées. */
export function registryQuery(tables: readonly string[], column: string): string {
  if (!TABLE.test(column)) throw new Error('Colonne invalide');
  for (const t of tables) if (!TABLE.test(t)) throw new Error('Table invalide');
  return `${tables
    .map((t) => `(SELECT "${column}"::text AS v FROM "${t}" WHERE id = $1::uuid)`)
    .join(' UNION ALL ')} LIMIT 1`;
}

export function createRegistryLookup(
  pool: Pick<PgPool, 'query'>,
  tables: readonly string[],
  column: string,
  now: () => number = Date.now,
  ttlMs = 10_000,
): (caseId: string) => Promise<string | null> {
  const sql = registryQuery(tables, column);
  const cache = new Map<string, { at: number; tag: string | null }>();
  return async (caseId) => {
    const hit = cache.get(caseId);
    if (hit !== undefined && now() - hit.at < ttlMs) return hit.tag;
    const result = await pool.query(sql, [caseId]);
    const tag = result.rows[0]?.v ?? null;
    if (cache.size > 5000) cache.clear();
    cache.set(caseId, { at: now(), tag });
    return tag;
  };
}

export function configFromEnv(env: NodeJS.ProcessEnv): {
  config: RouterConfig;
  tables: string[];
  column: string;
  port: number;
} {
  const upstreams: Record<string, string> = {};
  const raw = JSON.parse(env['ROUTER_UPSTREAMS'] ?? '{}') as Record<string, unknown>;
  for (const [version, url] of Object.entries(raw)) {
    if (typeof url !== 'string' || url === '') continue; // version retirée : adresse vide
    new URL(url);
    upstreams[version] = url;
  }
  const defaultVersion = env['ROUTER_DEFAULT_VERSION'] ?? '';
  if (!(defaultVersion in upstreams))
    throw new Error('ROUTER_DEFAULT_VERSION absente de ROUTER_UPSTREAMS');
  return {
    config: {
      upstreams,
      defaultVersion,
      cookieName: 'processia_app_version',
      cookieSecure: env['COOKIE_SECURE'] === 'true',
    },
    tables: (env['ROUTER_REGISTRY_TABLES'] ?? '').split(',').filter((t) => t !== ''),
    column: env['ROUTER_REGISTRY_COLUMN'] ?? 'app_version',
    port: Number.parseInt(env['ROUTER_PORT'] ?? '53000', 10),
  };
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) {
  const { config, tables, column, port } = configFromEnv(process.env);
  // `pg` vient de l'image de l'application (/app/node_modules) : l'aiguillage n'a aucune dépendance propre.
  const require = createRequire(process.env['ROUTER_PG_FROM'] ?? '/app/package.json');
  const pg = require('pg') as {
    Pool: new (options: { connectionString: string; max: number }) => PgPool;
  };
  const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] ?? '', max: 4 });
  const lookup =
    tables.length === 0 ? () => Promise.resolve(null) : createRegistryLookup(pool, tables, column);
  const log = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  createRouter({ config, lookup, log }).listen(port, '0.0.0.0', () => {
    log(
      `ROUTER_STARTED versions=${Object.keys(config.upstreams).join(',')} default=${config.defaultVersion}`,
    );
  });
}
