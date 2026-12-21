import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import {
  MANIFEST_MAX_BYTES,
  MANIFEST_PATH,
  SIGNATURE_PATH,
  parseManifest,
  type ManifestFile,
  type PackageManifest,
} from './manifest.js';
import { keyIdOf, loadPublicKey, verifyBytes } from './sign.js';
import {
  assertSafeEntryPath,
  fileSource,
  listTar,
  readEntry,
  readEntryBuffer,
  type ByteSource,
  type TarEntry,
} from './tar.js';

export type PackageErrorCode =
  | 'SIGNATURE_MISSING'
  | 'SIGNATURE_INVALID'
  | 'KEY_MISMATCH'
  | 'HASH_MISMATCH'
  | 'FILE_UNLISTED'
  | 'FILE_MISSING'
  | 'FILE_SIZE'
  | 'DEST_EXISTS'
  | 'EXTRACT_UNSAFE';

export class PackageError extends Error {
  constructor(
    readonly code: PackageErrorCode,
    detail: string,
  ) {
    super(`${code} : ${detail}`);
    this.name = 'PackageError';
  }
}

export interface VerifiedPackage {
  manifest: PackageManifest;
  /** Empreinte de la clé qui a signé (celle de la clé de confiance fournie). */
  keyId: string;
  /** Octets exacts du manifeste signé et de sa signature. */
  manifestBytes: Buffer;
  signatureBytes: Buffer;
}

export interface VerifyOptions {
  /** Appelé après chaque fichier haché (étapes longues : images). */
  onFile?: (path: string, index: number, total: number) => void;
}

async function readHeaderEntries(
  source: ByteSource,
  publicKeyPem: string,
  iterator: AsyncGenerator<TarEntry>,
): Promise<VerifiedPackage> {
  const first = await iterator.next();
  if (first.done === true || first.value.path !== MANIFEST_PATH || first.value.kind !== 'file') {
    throw new PackageError('SIGNATURE_MISSING', 'manifeste absent en tête d’archive');
  }
  const second = await iterator.next();
  if (
    second.done === true ||
    second.value.path !== SIGNATURE_PATH ||
    second.value.kind !== 'file'
  ) {
    throw new PackageError('SIGNATURE_MISSING', 'signature absente');
  }
  const manifestBytes = await readEntryBuffer(source, first.value, MANIFEST_MAX_BYTES);
  const signatureText = await readEntryBuffer(source, second.value, 256);
  const signatureBytes = Buffer.from(signatureText.toString('latin1').trim(), 'base64');
  const publicKey = loadPublicKey(publicKeyPem);
  // La signature est vérifiée avant toute lecture du reste de l'archive.
  if (!verifyBytes(manifestBytes, signatureBytes, publicKey)) {
    throw new PackageError('SIGNATURE_INVALID', 'la signature ne correspond pas au manifeste');
  }
  const manifest = parseManifest(manifestBytes);
  const keyId = keyIdOf(publicKey);
  if (manifest.signer.keyId !== keyId) {
    throw new PackageError('KEY_MISMATCH', 'le manifeste annonce une autre clé');
  }
  return { manifest, keyId, manifestBytes, signatureBytes };
}

/**
 * Vérifie le paquet sans rien extraire : signature du manifeste (première étape), puis empreinte
 * et taille de chaque entrée, et correspondance exacte entre les entrées et le manifeste. Aucun
 * octet n'est écrit sur le disque.
 */
export async function verifyPackage(
  file: string,
  publicKeyPem: string,
  options: VerifyOptions = {},
): Promise<VerifiedPackage> {
  const source = await fileSource(file);
  try {
    const iterator = listTar(source);
    const verified = await readHeaderEntries(source, publicKeyPem, iterator);
    const expected = new Map<string, ManifestFile>(verified.manifest.files.map((f) => [f.path, f]));
    const total = expected.size;
    let index = 0;
    for await (const entry of iterator) {
      const listed = expected.get(entry.path);
      if (entry.kind !== 'file' || listed === undefined) {
        throw new PackageError('FILE_UNLISTED', entry.path);
      }
      if (entry.size !== listed.size) throw new PackageError('FILE_SIZE', entry.path);
      const hash = createHash('sha256');
      for await (const chunk of readEntry(source, entry)) hash.update(chunk);
      if (hash.digest('hex') !== listed.sha256) throw new PackageError('HASH_MISMATCH', entry.path);
      expected.delete(entry.path);
      index += 1;
      options.onFile?.(entry.path, index, total);
    }
    if (expected.size > 0) {
      throw new PackageError('FILE_MISSING', [...expected.keys()][0] as string);
    }
    return verified;
  } finally {
    await source.close();
  }
}

/**
 * Vérifie puis extrait. La vérification complète précède toute écriture ; l'extraction écrit dans
 * un dossier de travail neuf, re-hache ce qu'elle écrit (le fichier pourrait changer entre les
 * deux lectures), puis renomme. Aucun lien n'est créé et chaque chemin est confiné au dossier.
 */
export async function extractPackage(
  file: string,
  publicKeyPem: string,
  destination: string,
  options: VerifyOptions = {},
): Promise<VerifiedPackage> {
  const dest = resolve(destination);
  const verified = await verifyPackage(file, publicKeyPem, options);
  const staging = `${dest}.partial-${randomBytes(4).toString('hex')}`;
  const source = await fileSource(file);
  try {
    await mkdir(dirname(dest), { recursive: true });
    if (await exists(dest)) {
      throw new PackageError('DEST_EXISTS', 'le dossier de destination existe déjà');
    }
    await mkdir(staging);
    const byPath = new Map<string, ManifestFile>(verified.manifest.files.map((f) => [f.path, f]));
    const iterator = listTar(source);
    const again = await readHeaderEntries(source, publicKeyPem, iterator);
    if (
      !again.manifestBytes.equals(verified.manifestBytes) ||
      !again.signatureBytes.equals(verified.signatureBytes)
    ) {
      throw new PackageError('HASH_MISMATCH', 'le paquet a changé pendant l’extraction');
    }
    await writeSmall(staging, MANIFEST_PATH, verified.manifestBytes);
    await writeSmall(
      staging,
      SIGNATURE_PATH,
      Buffer.from(`${verified.signatureBytes.toString('base64')}\n`),
    );
    for await (const entry of iterator) {
      const listed = byPath.get(entry.path);
      if (entry.kind !== 'file' || listed === undefined) {
        throw new PackageError('FILE_UNLISTED', entry.path);
      }
      await writeEntry(staging, source, entry, listed);
    }
    await rename(staging, dest);
    return verified;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  } finally {
    await source.close();
  }
}

function confine(root: string, path: string): string {
  const target = resolve(root, assertSafeEntryPath(path));
  if (!target.startsWith(root + sep)) throw new PackageError('EXTRACT_UNSAFE', path);
  return target;
}

async function writeSmall(root: string, path: string, data: Buffer): Promise<void> {
  const target = confine(root, path);
  await mkdir(dirname(target), { recursive: true });
  const handle = await open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o644,
  );
  try {
    await handle.write(data);
  } finally {
    await handle.close();
  }
}

async function writeEntry(
  root: string,
  source: ByteSource,
  entry: TarEntry,
  listed: ManifestFile,
): Promise<void> {
  const target = confine(root, entry.path);
  await mkdir(dirname(target), { recursive: true });
  const handle = await open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    listed.mode,
  );
  try {
    const hash = createHash('sha256');
    let written = 0;
    for await (const chunk of readEntry(source, entry)) {
      hash.update(chunk);
      written += chunk.length;
      await handle.write(chunk);
    }
    if (written !== listed.size) throw new PackageError('FILE_SIZE', entry.path);
    if (hash.digest('hex') !== listed.sha256) throw new PackageError('HASH_MISMATCH', entry.path);
    await handle.chmod(listed.mode);
  } finally {
    await handle.close();
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
