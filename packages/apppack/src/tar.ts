import { createReadStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

/**
 * Archive `.tar` (format ustar) lue et écrite sans dépendance. Le lecteur est volontairement
 * strict : il n'accepte que des fichiers et des dossiers, refuse tout lien, tout chemin absolu ou
 * remontant et tout dépassement de limite, car il lit des archives avant de leur faire confiance
 * (ADR 0054).
 */

export type TarErrorCode =
  | 'TAR_BAD_HEADER'
  | 'TAR_BAD_CHECKSUM'
  | 'TAR_TRUNCATED'
  | 'TAR_UNSAFE_PATH'
  | 'TAR_LINK_REFUSED'
  | 'TAR_TYPE_REFUSED'
  | 'TAR_DUPLICATE'
  | 'TAR_TOO_LARGE'
  | 'TAR_TOO_MANY'
  | 'TAR_TRAILING_DATA';

export class TarError extends Error {
  constructor(
    readonly code: TarErrorCode,
    detail: string,
  ) {
    super(`${code} : ${detail}`);
    this.name = 'TarError';
  }
}

const BLOCK = 512;
const CHUNK = 1024 * 1024;
/** Taille maximale d'un fichier de l'archive (champ de taille en octal sur 11 chiffres). */
export const TAR_MAX_FILE_SIZE = 8 * 1024 ** 3 - 1;

export interface TarLimits {
  /** Nombre maximal d'entrées (fichiers et dossiers). */
  maxEntries: number;
  /** Somme maximale des tailles des fichiers. */
  maxTotalSize: number;
  /** Autorise les entrées de type dossier (sources extraites de `git archive`). */
  allowDirs: boolean;
}

export const DEFAULT_TAR_LIMITS: TarLimits = {
  maxEntries: 100_000,
  maxTotalSize: 32 * 1024 ** 3,
  allowDirs: false,
};

/**
 * Chemin relatif sûr : ni absolu, ni lettre de lecteur, ni antislash, ni octet nul, ni segment
 * vide, `.` ou `..`. Retourne le chemin sans barre finale.
 */
export function assertSafeEntryPath(path: string): string {
  const clean = path.endsWith('/') ? path.slice(0, -1) : path;
  if (clean.length === 0 || clean.length > 4096) throw unsafe(path, 'chemin vide ou trop long');
  if (clean.startsWith('/')) throw unsafe(path, 'chemin absolu');
  if (clean.includes('\0') || clean.includes('\\')) throw unsafe(path, 'caractère interdit');
  if (/^[A-Za-z]:/.test(clean)) throw unsafe(path, 'lettre de lecteur');
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw unsafe(path, 'segment interdit');
    }
  }
  return clean;
}

function unsafe(path: string, why: string): TarError {
  return new TarError('TAR_UNSAFE_PATH', `${why} (${JSON.stringify(path.slice(0, 120))})`);
}

// --- Lecture --------------------------------------------------------------------------------

export interface ByteSource {
  readonly size: number;
  read(position: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export function bufferSource(buffer: Buffer): ByteSource {
  return {
    size: buffer.length,
    read: (position, length) => Promise.resolve(buffer.subarray(position, position + length)),
    close: () => Promise.resolve(),
  };
}

export async function fileSource(path: string): Promise<ByteSource> {
  const handle = await open(path, 'r');
  const { size } = await handle.stat();
  return {
    size,
    async read(position, length) {
      const buffer = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      return buffer.subarray(0, filled);
    },
    close: () => handle.close(),
  };
}

export interface TarEntry {
  path: string;
  size: number;
  kind: 'file' | 'dir';
  /** Droits : seuls les bits d'exécution sont conservés à l'extraction. */
  mode: number;
  /** Position des données dans l'archive. */
  dataOffset: number;
}

function parseOctal(field: Buffer, what: string): number {
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarError('TAR_BAD_HEADER', `${what} illisible`);
  return Number.parseInt(text, 8);
}

function cstring(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function checksumOk(header: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : (header[i] as number);
  return sum === parseOctal(header.subarray(148, 156), 'somme de contrôle');
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

/** Enregistrements d'un en-tête pax (`<longueur> clé=valeur\n`). */
function parsePax(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) throw new TarError('TAR_BAD_HEADER', 'en-tête pax illisible');
    const length = Number.parseInt(data.subarray(pos, space).toString('latin1'), 10);
    if (!Number.isInteger(length) || length <= space - pos || pos + length > data.length) {
      throw new TarError('TAR_BAD_HEADER', 'en-tête pax illisible');
    }
    const record = data.subarray(space + 1, pos + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}

/**
 * Parcourt les entrées de l'archive. Aucune donnée n'est écrite : l'appelant décide quoi faire de
 * chaque entrée (lire, hacher, extraire). Lève `TarError` à la première anomalie.
 */
export async function* listTar(
  source: ByteSource,
  limits: Partial<TarLimits> = {},
): AsyncGenerator<TarEntry> {
  const { maxEntries, maxTotalSize, allowDirs } = { ...DEFAULT_TAR_LIMITS, ...limits };
  const seen = new Set<string>();
  let position = 0;
  let count = 0;
  let total = 0;
  let pax: Map<string, string> | null = null;
  for (;;) {
    const header = await source.read(position, BLOCK);
    if (header.length === 0) throw new TarError('TAR_TRUNCATED', 'fin d’archive absente');
    if (header.length < BLOCK) throw new TarError('TAR_TRUNCATED', 'en-tête incomplet');
    if (isZeroBlock(header)) {
      // Fin d'archive : tout ce qui suit doit être nul.
      let rest = position;
      while (rest < source.size) {
        const chunk = await source.read(rest, CHUNK);
        if (chunk.length === 0) break;
        if (!isZeroBlock(chunk)) throw new TarError('TAR_TRAILING_DATA', 'données après la fin');
        rest += chunk.length;
      }
      return;
    }
    if (!checksumOk(header)) throw new TarError('TAR_BAD_CHECKSUM', `à l'offset ${position}`);
    const type = String.fromCharCode(header[156] as number);
    let size = parseOctal(header.subarray(124, 136), 'taille');
    const dataOffset = position + BLOCK;
    if (dataOffset + size > source.size) throw new TarError('TAR_TRUNCATED', 'données incomplètes');

    if (type === 'x' || type === 'g') {
      if (size > 64 * 1024) throw new TarError('TAR_BAD_HEADER', 'en-tête pax trop grand');
      const records = parsePax(await source.read(dataOffset, size));
      if (type === 'x') pax = records;
      position = dataOffset + Math.ceil(size / BLOCK) * BLOCK;
      continue;
    }
    if (type === '1' || type === '2') {
      throw new TarError('TAR_LINK_REFUSED', cstring(header.subarray(0, 100)));
    }
    if (type !== '0' && type !== '\0' && type !== '5') {
      throw new TarError('TAR_TYPE_REFUSED', `type ${JSON.stringify(type)}`);
    }

    let name = cstring(header.subarray(0, 100));
    const prefix = cstring(header.subarray(345, 500));
    if (prefix !== '') name = `${prefix}/${name}`;
    const override = pax?.get('path');
    if (override !== undefined) name = override;
    const paxSize = pax?.get('size');
    if (paxSize !== undefined) {
      size = Number.parseInt(paxSize, 10);
      if (!Number.isSafeInteger(size) || size < 0)
        throw new TarError('TAR_BAD_HEADER', 'taille pax');
    }
    pax = null;
    if (dataOffset + size > source.size) throw new TarError('TAR_TRUNCATED', 'données incomplètes');

    const kind = type === '5' ? 'dir' : 'file';
    if (kind === 'dir' && !allowDirs) throw new TarError('TAR_TYPE_REFUSED', 'dossier');
    const path = assertSafeEntryPath(name);
    count += 1;
    if (count > maxEntries) throw new TarError('TAR_TOO_MANY', `plus de ${maxEntries} entrées`);
    if (kind === 'file') {
      total += size;
      if (total > maxTotalSize) throw new TarError('TAR_TOO_LARGE', 'taille cumulée');
    }
    if (seen.has(path)) throw new TarError('TAR_DUPLICATE', path);
    seen.add(path);
    const mode = parseOctal(header.subarray(100, 108), 'droits');
    yield { path, size: kind === 'dir' ? 0 : size, kind, mode, dataOffset };
    position = dataOffset + Math.ceil((kind === 'dir' ? 0 : size) / BLOCK) * BLOCK;
  }
}

/** Données d'une entrée, par blocs de 1 Mio. */
export async function* readEntry(source: ByteSource, entry: TarEntry): AsyncGenerator<Buffer> {
  let done = 0;
  while (done < entry.size) {
    const chunk = await source.read(entry.dataOffset + done, Math.min(CHUNK, entry.size - done));
    if (chunk.length === 0) throw new TarError('TAR_TRUNCATED', entry.path);
    done += chunk.length;
    yield chunk;
  }
}

/** Entrée entière en mémoire (manifeste, signature), bornée par `max`. */
export async function readEntryBuffer(
  source: ByteSource,
  entry: TarEntry,
  max: number,
): Promise<Buffer> {
  if (entry.size > max) throw new TarError('TAR_TOO_LARGE', entry.path);
  const parts: Buffer[] = [];
  for await (const chunk of readEntry(source, entry)) parts.push(chunk);
  return Buffer.concat(parts);
}

// --- Écriture -------------------------------------------------------------------------------

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

/** Découpe un chemin en (préfixe, nom) ustar. */
function splitPath(path: string): { prefix: string; name: string } {
  const bytes = Buffer.byteLength(path);
  if (bytes <= 100) return { prefix: '', name: path };
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100 && name !== '') {
      return { prefix, name };
    }
  }
  throw new TarError('TAR_UNSAFE_PATH', `chemin trop long : ${path.slice(0, 80)}…`);
}

function buildHeader(path: string, size: number, mode: number, mtime: number): Buffer {
  const { prefix, name } = splitPath(path);
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(mode & 0o777, 8), 100, 'latin1');
  header.write(octal(0, 8), 108, 'latin1');
  header.write(octal(0, 8), 116, 'latin1');
  header.write(octal(size, 12), 124, 'latin1');
  header.write(octal(mtime, 12), 136, 'latin1');
  header.write('        ', 148, 'latin1');
  header.write('0', 156, 'latin1');
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return header;
}

/** Écrivain séquentiel : archives reproductibles (date fixe, propriétaire nul). */
export class TarWriter {
  private constructor(
    private readonly handle: FileHandle,
    private readonly mtime: number,
  ) {}

  static async create(file: string, mtimeSeconds = 0): Promise<TarWriter> {
    return new TarWriter(await open(file, 'wx', 0o600), mtimeSeconds);
  }

  private async write(data: Buffer): Promise<void> {
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await this.handle.write(data, offset, data.length - offset);
      offset += bytesWritten;
    }
  }

  private async pad(size: number): Promise<void> {
    const rest = size % BLOCK;
    if (rest !== 0) await this.write(Buffer.alloc(BLOCK - rest));
  }

  async addBuffer(path: string, data: Buffer, mode = 0o644): Promise<void> {
    const clean = assertSafeEntryPath(path);
    await this.write(buildHeader(clean, data.length, mode, this.mtime));
    await this.write(data);
    await this.pad(data.length);
  }

  /** Copie un fichier du disque ; `size` doit être sa taille au moment du hachage. */
  async addFile(path: string, source: string, size: number, mode = 0o644): Promise<void> {
    const clean = assertSafeEntryPath(path);
    if (size > TAR_MAX_FILE_SIZE) throw new TarError('TAR_TOO_LARGE', clean);
    await this.write(buildHeader(clean, size, mode, this.mtime));
    let copied = 0;
    for await (const chunk of createReadStream(source, { highWaterMark: CHUNK })) {
      const buffer = chunk as Buffer;
      copied += buffer.length;
      if (copied > size)
        throw new TarError('TAR_BAD_HEADER', `${clean} a grossi pendant l'écriture`);
      await this.write(buffer);
    }
    if (copied !== size)
      throw new TarError('TAR_TRUNCATED', `${clean} a changé pendant l'écriture`);
    await this.pad(size);
  }

  async finish(): Promise<void> {
    await this.write(Buffer.alloc(BLOCK * 2));
    await this.handle.sync();
    await this.handle.close();
  }

  async abort(): Promise<void> {
    await this.handle.close().catch(() => undefined);
  }
}
