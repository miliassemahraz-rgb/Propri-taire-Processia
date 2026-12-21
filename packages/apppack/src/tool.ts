import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PackageInput } from './build.js';
import { TarWriter } from './tar.js';

/** Image qui fournit Node 22 quand la machine n'en a pas (seul Docker est exigé). */
export const NODE_RUNTIME_IMAGE = 'node:22-bookworm-slim';

/**
 * Lanceur POSIX de `processia-app`. Il utilise le Node 22 de la machine ; sinon il copie le
 * binaire `node` de l'image officielle (`docker create` puis `docker cp`, sans démarrer de
 * conteneur) dans `runtime/` : Docker reste le seul prérequis.
 */
export const LAUNCHER = `#!/bin/sh
# processia-app : installation, mise à jour, retour arrière, sauvegarde et état d'une application.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
root=$(dirname "$here")
main="$root/lib/cli/main.js"

node_ok() {
  "$1" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null
}

if command -v node >/dev/null 2>&1 && node_ok node; then
  exec node "$main" "$@"
fi
if [ -x "$root/runtime/node" ] && node_ok "$root/runtime/node"; then
  exec "$root/runtime/node" "$main" "$@"
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "ERREUR NODE_MISSING : ni Node 22 ni Docker n'est disponible sur cette machine." >&2
  exit 1
fi
echo "Node 22 absent : copie du binaire depuis l'image ${NODE_RUNTIME_IMAGE}." >&2
mkdir -p "$root/runtime"
cid=$(docker create ${NODE_RUNTIME_IMAGE})
if ! docker cp "$cid:/usr/local/bin/node" "$root/runtime/node" >/dev/null; then
  docker rm "$cid" >/dev/null 2>&1 || true
  echo "ERREUR NODE_MISSING : copie impossible depuis ${NODE_RUNTIME_IMAGE}." >&2
  exit 1
fi
docker rm "$cid" >/dev/null 2>&1 || true
exec "$root/runtime/node" "$main" "$@"
`;

/** Dossier des fichiers JavaScript compilés du paquet (`dist`), à côté de `src` ou de lui-même. */
export function defaultToolLibDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

/**
 * Fichiers de l'outil : `bin/processia-app` (lanceur) et `lib/**` (JavaScript compilé, sans
 * dépendance). Les cartes de source et les déclarations ne sont pas livrées.
 */
export async function collectToolInputs(
  prefix: string,
  libDir = defaultToolLibDir(),
): Promise<PackageInput[]> {
  const inputs: PackageInput[] = [
    { path: `${prefix}/bin/processia-app`, data: Buffer.from(LAUNCHER), executable: true },
    { path: `${prefix}/lib/package.json`, data: Buffer.from('{"type":"module"}\n') },
  ];
  for await (const file of walk(libDir)) {
    const rel = relative(libDir, file).split('\\').join('/');
    if (!rel.endsWith('.js') || rel.endsWith('.test.js')) continue;
    inputs.push({ path: `${prefix}/lib/${rel}`, data: await readFile(file) });
  }
  if (!inputs.some((i) => i.path === `${prefix}/lib/cli/main.js`)) {
    throw new Error(
      `Outil processia-app non construit : lancer « pnpm --filter @processia/apppack build » (${libDir})`,
    );
  }
  return inputs;
}

/**
 * Archive `.tar` de l'outil seul (premier téléchargement) : lanceur, bibliothèque et clé publique de
 * la plateforme (point d'ancrage de confiance). L'archive n'est pas signée : elle est livrée par la
 * session authentifiée de Processia, et c'est elle qui fixe la clé que les paquets doivent porter.
 */
export async function buildToolArchive(options: {
  outFile: string;
  publicKeyPem: string;
  createdAt: Date;
  libDir?: string;
}): Promise<void> {
  const inputs = await collectToolInputs('processia-app', options.libDir);
  inputs.push({ path: 'processia-app/platform.pub', data: Buffer.from(options.publicKeyPem) });
  const writer = await TarWriter.create(
    options.outFile,
    Math.floor(options.createdAt.getTime() / 1000),
  );
  try {
    for (const input of inputs.sort((a, b) => (a.path < b.path ? -1 : 1))) {
      await writer.addBuffer(
        input.path,
        input.data as Buffer,
        input.executable === true ? 0o755 : 0o644,
      );
    }
    await writer.finish();
  } catch (error) {
    await writer.abort();
    throw error;
  }
}
