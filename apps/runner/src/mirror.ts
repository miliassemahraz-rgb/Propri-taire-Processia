/**
 * Miroir npm en lecture et en liste blanche (WP-32, ADR 0043).
 *
 * Ce fichier est AUTONOME (modules de Node uniquement, syntaxe effaçable) : le runner le copie tel
 * quel dans un conteneur « sidecar » qui a un pied sur le réseau interne de la tâche et l'autre sur
 * un réseau avec sortie. C'est la seule voie de sortie du bac à sable, et elle ne laisse passer que
 * les métadonnées et les archives des paquets autorisés :
 *
 * - seuls `GET` et `HEAD` sont acceptés ;
 * - un paquet est servi s'il est dans la liste blanche, ou s'il a été déclaré (dépendances,
 *   dépendances optionnelles ou de pairs) dans les métadonnées d'un paquet autorisé déjà servi ;
 * - les adresses d'archives des métadonnées sont réécrites vers le miroir : le client n'a aucune
 *   raison de contacter une autre adresse.
 *
 * Lancé comme programme : MIRROR_UPSTREAM, MIRROR_ALLOWED (tableau JSON), MIRROR_PORT (4873).
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

export interface MirrorOptions {
  /** Adresse du registre en amont, sans barre finale. */
  upstream: string;
  /** Noms autorisés (liste blanche). */
  allowed: Iterable<string>;
  fetchImpl?: typeof fetch;
}

const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const TARBALL = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.tgz$/;
const MAX_TARBALL_BYTES = 200 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: object): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

interface Packument {
  versions?: Record<
    string,
    {
      dist?: { tarball?: string };
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }
  >;
}

function dependencyNames(document: Packument): string[] {
  const names = new Set<string>();
  for (const version of Object.values(document.versions ?? {})) {
    for (const section of [
      version.dependencies,
      version.optionalDependencies,
      version.peerDependencies,
    ]) {
      for (const dep of Object.keys(section ?? {})) if (NAME.test(dep)) names.add(dep);
    }
  }
  return [...names];
}

export function createMirror(options: MirrorOptions): Server {
  const allowed = new Set(options.allowed);
  const reachable = new Set<string>();
  const upstream = options.upstream.replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  // Fermeture des dépendances déclarées depuis la liste blanche, calculée une seule fois (à la
  // première demande d'un nom inconnu) : un parcours unique, quelle que soit la concurrence.
  let walk: Promise<boolean> | undefined;
  let walked = false;

  /** Noms déclarés (toutes versions) par un paquet ; métadonnées abrégées, jamais conservées. */
  async function declaredBy(name: string): Promise<string[]> {
    const response = await doFetch(`${upstream}/${name.replace('/', '%2f')}`, {
      headers: { accept: 'application/vnd.npm.install-v1+json, application/json;q=0.8' },
    });
    if (response.status === 404) return [];
    if (!response.ok) throw new Error('amont');
    return dependencyNames((await response.json()) as Packument);
  }

  /** Vrai si le parcours est allé à son terme (aucune lecture amont en échec). */
  async function walkClosure(): Promise<boolean> {
    const seen = new Set<string>();
    let frontier = [...allowed].filter((n) => NAME.test(n));
    let complete = true;
    while (frontier.length > 0) {
      for (const n of frontier) seen.add(n);
      const next = new Set<string>();
      // Peu de lectures à la fois : les métadonnées de gros paquets pèsent dans un petit conteneur.
      for (let i = 0; i < frontier.length; i += 4) {
        const lists = await Promise.all(
          frontier.slice(i, i + 4).map((n) =>
            declaredBy(n).catch(() => {
              complete = false;
              return [] as string[];
            }),
          ),
        );
        for (const list of lists) {
          for (const dep of list) {
            reachable.add(dep);
            if (!seen.has(dep)) next.add(dep);
          }
        }
      }
      frontier = [...next];
    }
    return complete;
  }

  /**
   * Un client qui part d'un fichier de verrouillage demande l'archive d'une dépendance transitive
   * sans avoir lu les métadonnées de son parent : on admet alors tout nom déclaré, de proche en
   * proche, par un paquet de la liste blanche. Un nom que personne d'autorisé ne déclare reste
   * refusé.
   */
  async function isAllowed(name: string): Promise<boolean> {
    if (allowed.has(name) || reachable.has(name)) return true;
    if (walked) return false;
    walk ??= walkClosure().then((complete) => {
      // Une lecture en échec n'est pas définitive : le prochain nom inconnu relance le parcours.
      walked = complete;
      walk = undefined;
      return complete;
    });
    const running = walk;
    let done = false;
    void running.finally(() => {
      done = true;
    });
    while (!reachable.has(name) && !done) await new Promise((r) => setTimeout(r, 25));
    return reachable.has(name);
  }

  async function packument(name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const accept = req.headers.accept;
    const response = await doFetch(`${upstream}/${name.replace('/', '%2f')}`, {
      headers: { accept: typeof accept === 'string' ? accept : 'application/json' },
    });
    if (!response.ok) {
      send(res, response.status === 404 ? 404 : 502, { error: 'upstream' });
      return;
    }
    const document = (await response.json()) as {
      versions?: Record<
        string,
        {
          dist?: { tarball?: string };
          dependencies?: Record<string, string>;
          optionalDependencies?: Record<string, string>;
          peerDependencies?: Record<string, string>;
        }
      >;
    };
    const host = req.headers.host ?? 'registry:4873';
    for (const version of Object.values(document.versions ?? {})) {
      for (const section of [
        version.dependencies,
        version.optionalDependencies,
        version.peerDependencies,
      ]) {
        for (const dep of Object.keys(section ?? {})) if (NAME.test(dep)) reachable.add(dep);
      }
      if (version.dist?.tarball !== undefined) {
        const file = version.dist.tarball.split('/').pop() ?? '';
        version.dist.tarball = `http://${host}/${name}/-/${file}`;
      }
    }
    send(res, 200, document);
  }

  async function tarball(
    name: string,
    file: string,
    method: string,
    res: ServerResponse,
  ): Promise<void> {
    const response = await doFetch(`${upstream}/${name}/-/${file}`);
    if (!response.ok || response.body === null) {
      send(res, response.status === 404 ? 404 : 502, { error: 'upstream' });
      return;
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > MAX_TARBALL_BYTES) {
      send(res, 413, { error: 'archive trop volumineuse' });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    let total = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > MAX_TARBALL_BYTES) {
        res.destroy();
        return;
      }
      res.write(chunk);
    }
    res.end();
  }

  return createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        send(res, 405, { error: 'lecture seule' });
        return;
      }
      let path: string;
      try {
        path = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
      } catch {
        send(res, 400, { error: 'adresse invalide' });
        return;
      }
      if (path === '/-/ping') {
        send(res, 200, {});
        return;
      }
      const parts = path.replace(/^\/+/, '').split('/');
      const tarballAt = parts.indexOf('-');
      const name = (tarballAt === -1 ? parts : parts.slice(0, tarballAt)).join('/');
      if (!NAME.test(name) || parts.includes('..')) {
        send(res, 404, { error: 'introuvable' });
        return;
      }
      if (!(await isAllowed(name))) {
        send(res, 403, { error: `dépendance non autorisée : ${name}` });
        return;
      }
      if (tarballAt === -1) {
        await packument(name, req, res);
        return;
      }
      const file = parts.slice(tarballAt + 1).join('/');
      if (!TARBALL.test(file)) {
        send(res, 404, { error: 'introuvable' });
        return;
      }
      await tarball(name, file, method, res);
    })().catch(() => {
      if (!res.headersSent) send(res, 502, { error: 'amont indisponible' });
      else res.destroy();
    });
  });
}

// Lancé comme programme dans le conteneur sidecar.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const allowed = JSON.parse(process.env.MIRROR_ALLOWED ?? '[]') as string[];
  const server = createMirror({
    upstream: process.env.MIRROR_UPSTREAM ?? 'https://registry.npmjs.org',
    allowed,
  });
  server.listen(Number(process.env.MIRROR_PORT ?? '4873'), '0.0.0.0');
}
