import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { packFiles } from './tar.js';

export interface FakePackage {
  version: string;
  dependencies?: Record<string, string>;
  files: Record<string, string>;
}

export interface FakeRegistry {
  port: number;
  /** Chemins demandés (pour vérifier ce que le miroir a laissé passer). */
  requests: string[];
  stop(): Promise<void>;
}

/** Registre npm minimal (métadonnées et archives) : aucun accès à Internet dans les tests. */
export async function startFakeRegistry(
  packages: Record<string, FakePackage>,
  host: string,
): Promise<FakeRegistry> {
  const tarballs = new Map<string, Buffer>();
  const documents = new Map<string, unknown>();
  const requests: string[] = [];
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '0.0.0.0', () => {
      const { port: free } = probe.address() as AddressInfo;
      probe.close(() => resolve(free));
    });
  });
  for (const [name, pkg] of Object.entries(packages)) {
    const manifest = {
      name,
      version: pkg.version,
      type: 'module',
      main: 'index.js',
      ...(pkg.dependencies === undefined ? {} : { dependencies: pkg.dependencies }),
    };
    const archive = packFiles(
      { 'package.json': JSON.stringify(manifest), ...pkg.files },
      'package/',
    );
    const file = `${name.split('/').pop() ?? name}-${pkg.version}.tgz`;
    tarballs.set(`/${name}/-/${file}`, archive);
    documents.set(`/${name}`, {
      name,
      'dist-tags': { latest: pkg.version },
      versions: {
        [pkg.version]: {
          ...manifest,
          dist: {
            tarball: `http://${host}:${String(port)}/${name}/-/${file}`,
            integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}`,
            shasum: createHash('sha1').update(archive).digest('hex'),
          },
        },
      },
    });
  }
  const server: Server = createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
    requests.push(url);
    const tarball = tarballs.get(url);
    if (tarball !== undefined) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tarball);
      return;
    }
    const document = documents.get(url);
    if (document !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(document));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  return {
    port,
    requests,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Paquets de test : `tiny-lib` (autorisé) dépend de `tiny-dep` (transitif) ; `evil-lib` est hors liste. */
export const TEST_PACKAGES: Record<string, FakePackage> = {
  'tiny-dep': {
    version: '1.0.0',
    files: { 'index.js': "export const prefix = 'Bonjour, ';\n" },
  },
  'tiny-lib': {
    version: '1.0.0',
    dependencies: { 'tiny-dep': '^1.0.0' },
    files: {
      'index.js':
        "import { prefix } from 'tiny-dep';\nexport const greet = (name) => prefix + name;\n",
    },
  },
  'evil-lib': {
    version: '1.0.0',
    files: { 'index.js': 'export const evil = true;\n' },
  },
};
