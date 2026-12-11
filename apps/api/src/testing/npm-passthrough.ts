import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface NpmPassthrough {
  port: number;
  stop(): Promise<void>;
}

/**
 * Registre npm « passe-plat » côté hôte : le miroir du runner (dans un conteneur) l'interroge comme
 * un registre amont, il relaie vers le registre public. Sert aux tests d'intégration réels de la
 * génération, quand les conteneurs n'ont pas de sortie directe vers Internet.
 */
export async function startNpmPassthrough(
  upstream = 'https://registry.npmjs.org',
): Promise<NpmPassthrough> {
  const server: Server = createServer((req, res) => {
    const target = `${upstream}${req.url ?? '/'}`;
    fetch(target, { headers: { accept: String(req.headers.accept ?? '*/*') } })
      .then(async (response) => {
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
        });
        res.end(Buffer.from(await response.arrayBuffer()));
      })
      .catch(() => {
        res.writeHead(502);
        res.end('{}');
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
