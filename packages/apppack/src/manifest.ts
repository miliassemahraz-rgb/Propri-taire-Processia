import { assertSafeEntryPath } from './tar.js';

/** Noms réservés de l'archive : le manifeste et sa signature sont les deux premières entrées. */
export const MANIFEST_PATH = 'manifest.json';
export const SIGNATURE_PATH = 'manifest.sig';
export const IMAGES_ARCHIVE_PATH = 'images/images.tar';
export const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
  /** 0o755 pour les fichiers exécutables, 0o644 sinon. */
  mode: number;
}

export interface ManifestImage {
  service: string;
  ref: string;
  /** Identifiant de l'image au moment de la construction (information). */
  id: string;
}

export type MigrationStrategy = 'on-start' | 'script' | 'parallel';
export const PLAN_FILE = 'migration/plan.json';

export interface PackageManifest {
  format: 1;
  app: { slug: string; name: string; version: string };
  model: { version: number; revision: string };
  createdAt: string;
  signer: { algorithm: 'ed25519'; keyId: string };
  /** Fichier compose du paquet et nom de projet par défaut. */
  compose: { file: string; project: string };
  /** Images exportées (`images/images.tar`) ; vide : construction à l'installation. */
  images: ManifestImage[];
  /**
   * Sort des dossiers en cours (WP-39) : `on-start` (les migrations de l'application au démarrage
   * suffisent), `script` (migration des états, `migration/plan.json`) ou `parallel` (les deux
   * versions tournent, un aiguillage route chaque dossier vers sa version).
   */
  migration: { strategy: MigrationStrategy; plan?: string };
  files: ManifestFile[];
}

export class ManifestError extends Error {
  constructor(detail: string) {
    super(`MANIFEST_INVALID : ${detail}`);
    this.name = 'ManifestError';
  }
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** Références d'images : nom, étiquette ou empreinte ; jamais d'espace ni de métacaractère. */
export const IMAGE_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,200}$/;
const SERVICE_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown, what: string, max = 200): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new ManifestError(what);
  }
  return value;
}

/** Valide le contenu d'un manifeste lu (déjà authentifié par sa signature). */
export function parseManifest(bytes: Buffer): PackageManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManifestError('JSON illisible');
  }
  if (!isRecord(raw) || raw['format'] !== 1) throw new ManifestError('format inconnu');
  const app = raw['app'];
  const model = raw['model'];
  const signer = raw['signer'];
  const compose = raw['compose'];
  const migration = raw['migration'];
  if (!isRecord(app) || !isRecord(model) || !isRecord(signer) || !isRecord(compose)) {
    throw new ManifestError('structure');
  }
  const slug = str(app['slug'], 'app.slug');
  const version = str(app['version'], 'app.version');
  if (!SLUG_PATTERN.test(slug)) throw new ManifestError('app.slug');
  if (!VERSION_PATTERN.test(version)) throw new ManifestError('app.version');
  if (!Number.isInteger(model['version']) || (model['version'] as number) < 1) {
    throw new ManifestError('model.version');
  }
  if (signer['algorithm'] !== 'ed25519') throw new ManifestError('signer.algorithm');
  const keyId = str(signer['keyId'], 'signer.keyId', 64);
  if (!SHA256_PATTERN.test(keyId)) throw new ManifestError('signer.keyId');
  const project = str(compose['project'], 'compose.project', 60);
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)) throw new ManifestError('compose.project');
  const strategy = isRecord(migration) ? migration['strategy'] : undefined;
  if (strategy !== 'on-start' && strategy !== 'script' && strategy !== 'parallel') {
    throw new ManifestError('migration.strategy');
  }
  if ((strategy === 'on-start') !== (!isRecord(migration) || migration['plan'] === undefined)) {
    throw new ManifestError('migration.plan');
  }
  if (isRecord(migration) && migration['plan'] !== undefined && migration['plan'] !== PLAN_FILE) {
    throw new ManifestError('migration.plan');
  }
  const composeFile = assertSafeEntryPath(str(compose['file'], 'compose.file', 200));

  const images: ManifestImage[] = [];
  if (!Array.isArray(raw['images'])) throw new ManifestError('images');
  for (const item of raw['images']) {
    if (!isRecord(item)) throw new ManifestError('images');
    const service = str(item['service'], 'images.service', 41);
    const ref = str(item['ref'], 'images.ref', 201);
    if (!SERVICE_PATTERN.test(service) || !IMAGE_REF_PATTERN.test(ref)) {
      throw new ManifestError('images');
    }
    images.push({
      service,
      ref,
      id: typeof item['id'] === 'string' ? item['id'].slice(0, 100) : '',
    });
  }

  const files: ManifestFile[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw['files'])) throw new ManifestError('files');
  for (const item of raw['files']) {
    if (!isRecord(item)) throw new ManifestError('files');
    const path = assertSafeEntryPath(str(item['path'], 'files.path', 4096));
    if (path === MANIFEST_PATH || path === SIGNATURE_PATH || seen.has(path)) {
      throw new ManifestError(`files.path ${path}`);
    }
    seen.add(path);
    const size = item['size'];
    const mode = item['mode'];
    const sha256 = item['sha256'];
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new ManifestError(`files.size ${path}`);
    }
    if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) {
      throw new ManifestError(`files.sha256 ${path}`);
    }
    if (mode !== 0o644 && mode !== 0o755) throw new ManifestError(`files.mode ${path}`);
    files.push({ path, size, sha256, mode });
  }
  if (!seen.has(composeFile)) throw new ManifestError('compose.file absent des fichiers');
  if (strategy !== 'on-start' && !seen.has(PLAN_FILE)) {
    throw new ManifestError('migration.plan absent des fichiers');
  }
  if (images.length > 0 && !seen.has(IMAGES_ARCHIVE_PATH)) {
    throw new ManifestError('images sans archive');
  }
  return {
    format: 1,
    app: { slug, name: str(app['name'], 'app.name'), version },
    model: {
      version: model['version'] as number,
      revision: str(model['revision'], 'model.revision', 64),
    },
    createdAt: str(raw['createdAt'], 'createdAt', 40),
    signer: { algorithm: 'ed25519', keyId },
    compose: { file: composeFile, project },
    images,
    migration: strategy === 'on-start' ? { strategy } : { strategy, plan: PLAN_FILE },
    files,
  };
}

/** Comparaison numérique de deux versions `x.y.z` (négatif : `a` < `b`). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
