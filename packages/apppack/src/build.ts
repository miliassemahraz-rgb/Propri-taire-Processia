import { createHash, createPublicKey } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import {
  MANIFEST_PATH,
  SIGNATURE_PATH,
  SLUG_PATTERN,
  VERSION_PATTERN,
  IMAGE_REF_PATTERN,
  type ManifestFile,
  type ManifestImage,
  type PackageManifest,
} from './manifest.js';
import { keyIdOf, loadPrivateKey, publicKeyPemOf, signBytes } from './sign.js';
import { TarWriter, assertSafeEntryPath, TAR_MAX_FILE_SIZE } from './tar.js';

export class BuildError extends Error {
  constructor(
    readonly code: 'INPUT_INVALID' | 'SECRET_REFUSED' | 'OUTPUT_EXISTS',
    detail: string,
  ) {
    super(`${code} : ${detail}`);
    this.name = 'BuildError';
  }
}

/** Un fichier du paquet : en mémoire (`data`) ou sur disque (`file`, images exportées). */
export interface PackageInput {
  path: string;
  data?: Buffer;
  file?: string;
  executable?: boolean;
}

export interface BuildPackageOptions {
  outFile: string;
  /** Clé privée Ed25519 (PEM) de la plateforme : jamais journalisée. */
  privateKeyPem: string;
  app: { slug: string; name: string; version: string };
  model: { version: number; revision: string };
  createdAt: Date;
  composeFile: string;
  composeProject: string;
  images: ManifestImage[];
  inputs: PackageInput[];
  /** Sort des dossiers en cours (WP-39) ; absent : `on-start`. */
  migration?: PackageManifest['migration'];
}

/** Fichiers qui ne doivent jamais entrer dans un paquet. */
const FORBIDDEN_NAME =
  /(^|\/)(\.env(\.(?!example$)[^/]*)?|id_rsa[^/]*|id_ed25519[^/]*|[^/]+\.(pem|p12|pfx))$/;
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/;
/** Taille au-delà de laquelle un fichier n'est pas relu à la recherche de clés (images exportées). */
const SCAN_MAX_BYTES = 4 * 1024 * 1024;

/** Refuse un fichier susceptible de contenir un secret. Le message ne cite jamais le contenu. */
export function assertNoSecretFile(path: string, data?: Buffer): void {
  if (FORBIDDEN_NAME.test(path)) throw new BuildError('SECRET_REFUSED', `fichier ${path}`);
  if (
    data !== undefined &&
    data.length <= SCAN_MAX_BYTES &&
    PRIVATE_KEY_BLOCK.test(data.toString('latin1'))
  ) {
    throw new BuildError('SECRET_REFUSED', `clé privée dans ${path}`);
  }
}

async function hashFile(file: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Construit et signe le paquet. Le manifeste (empreinte et taille de chaque fichier) est signé,
 * puis écrit en premier dans l'archive, suivi de sa signature et des fichiers. La sortie est
 * écrite sous un nom provisoire puis renommée.
 */
export async function buildPackage(options: BuildPackageOptions): Promise<PackageManifest> {
  const { app, model } = options;
  if (!SLUG_PATTERN.test(app.slug) || !VERSION_PATTERN.test(app.version)) {
    throw new BuildError('INPUT_INVALID', 'identifiant ou version de l’application');
  }
  for (const image of options.images) {
    if (!IMAGE_REF_PATTERN.test(image.ref))
      throw new BuildError('INPUT_INVALID', 'référence d’image');
  }
  const privateKey = loadPrivateKey(options.privateKeyPem);
  const publicKey = createPublicKey(publicKeyPemOf(privateKey));

  const files: ManifestFile[] = [];
  const seen = new Set<string>();
  const sorted = [...options.inputs].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  for (const input of sorted) {
    const path = assertSafeEntryPath(input.path);
    if (path === MANIFEST_PATH || path === SIGNATURE_PATH || seen.has(path)) {
      throw new BuildError('INPUT_INVALID', `chemin réservé ou en double : ${path}`);
    }
    seen.add(path);
    if ((input.data === undefined) === (input.file === undefined)) {
      throw new BuildError('INPUT_INVALID', `source du fichier ${path}`);
    }
    assertNoSecretFile(path, input.data);
    const mode = input.executable === true ? 0o755 : 0o644;
    if (input.data !== undefined) {
      files.push({
        path,
        size: input.data.length,
        sha256: createHash('sha256').update(input.data).digest('hex'),
        mode,
      });
    } else {
      const { sha256, size } = await hashFile(input.file as string);
      if (size > TAR_MAX_FILE_SIZE)
        throw new BuildError('INPUT_INVALID', `fichier trop gros : ${path}`);
      files.push({ path, size, sha256, mode });
    }
  }
  if (!seen.has(options.composeFile))
    throw new BuildError('INPUT_INVALID', 'fichier compose absent');

  const manifest: PackageManifest = {
    format: 1,
    app: { ...app },
    model: { ...model },
    createdAt: options.createdAt.toISOString(),
    signer: { algorithm: 'ed25519', keyId: keyIdOf(publicKey) },
    compose: { file: options.composeFile, project: options.composeProject },
    images: options.images,
    migration: options.migration ?? { strategy: 'on-start' },
    files,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const signature = signBytes(manifestBytes, privateKey);

  const partial = `${options.outFile}.partial`;
  await rm(partial, { force: true });
  try {
    await stat(options.outFile);
    throw new BuildError('OUTPUT_EXISTS', 'le fichier de sortie existe déjà');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const writer = await TarWriter.create(partial, Math.floor(options.createdAt.getTime() / 1000));
  try {
    await writer.addBuffer(MANIFEST_PATH, manifestBytes);
    await writer.addBuffer(SIGNATURE_PATH, Buffer.from(`${signature.toString('base64')}\n`));
    const byPath = new Map(sorted.map((input) => [assertSafeEntryPath(input.path), input]));
    for (const entry of files) {
      const input = byPath.get(entry.path) as PackageInput;
      if (input.data !== undefined) await writer.addBuffer(entry.path, input.data, entry.mode);
      else await writer.addFile(entry.path, input.file as string, entry.size, entry.mode);
    }
    await writer.finish();
  } catch (error) {
    await writer.abort();
    await rm(partial, { force: true });
    throw error;
  }
  await rename(partial, options.outFile);
  return manifest;
}
