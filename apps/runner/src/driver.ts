import type { Readable } from 'node:stream';
import type { EffectiveLimits } from './config.js';

/**
 * Abstraction du bac à sable (WP-32, ADR 0042). Le runner ne connaît que ces interfaces : en
 * développement `DockerDriver` pilote Docker ; sur Scaleway (WP-41) un pilote Kubernetes créera des
 * pods dans un espace de noms dédié, avec les mêmes garanties (voir le tableau de l'ADR 0042).
 */

export interface SessionSpec {
  /** Identifiant de la tâche (sert aux noms et aux étiquettes ; jamais un contenu du projet). */
  taskId: string;
  missionId: string;
  image: string;
  limits: EffectiveLimits;
  /** Variables de l'environnement de base de toutes les commandes (aucun secret de la plateforme). */
  env: Record<string, string>;
}

export interface ExecSpec {
  argv: readonly string[];
  env?: Record<string, string>;
  timeoutMs: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Le noyau a tué un processus pour dépassement de mémoire. */
  oomKilled: boolean;
  durationMs: number;
}

export interface SidecarSpec {
  /** Nom court (`postgres`, `s3`, `registry`) : suffixe du nom de conteneur et alias DNS. */
  alias: string;
  image: string;
  env?: Record<string, string>;
  command?: readonly string[];
  /** Volumes en mémoire : chemin dans le conteneur vers taille en Mo. */
  tmpfs?: Record<string, number>;
  memoryMb: number;
  pids: number;
  /** Privilèges ajoutés (par défaut aucun : `--cap-drop ALL`). */
  capAdd?: readonly string[];
  /** Le conteneur a aussi accès à un réseau avec sortie (le miroir npm seulement). */
  egress?: boolean;
  /** Fichiers copiés avant le démarrage : contenu vers chemin dans le conteneur. */
  files?: readonly { content: Buffer; path: string }[];
  user?: string;
  readOnly?: boolean;
}

export interface Sidecar {
  readonly name: string;
  exec(argv: readonly string[], timeoutMs: number): Promise<ExecResult>;
  stop(): Promise<void>;
}

export interface SandboxSession {
  /** Dépose une archive `.tar.gz` à la racine de l'espace de travail (extraction dans le bac à sable). */
  putArchive(archive: Readable | Buffer): Promise<{ ok: boolean; detail: string }>;
  exec(spec: ExecSpec): Promise<ExecResult>;
  /** Lit un fichier de l'espace de travail ; `null` s'il manque ou dépasse `maxBytes`. */
  readFile(relativePath: string, maxBytes: number): Promise<Buffer | null>;
  /** Archive `.tar.gz` de chemins relatifs de l'espace de travail ; `null` si aucun n'existe. */
  archive(relativePaths: readonly string[], maxBytes: number): Promise<Buffer | null>;
  startSidecar(spec: SidecarSpec): Promise<Sidecar>;
  /** Le conteneur a été tué (délai dépassé) : plus aucune commande n'est possible. */
  readonly dead: boolean;
  /** Supprime conteneurs, réseau et volumes de la tâche ; idempotent. */
  destroy(): Promise<void>;
}

/** Config normalisée d'un compose (sortie de `docker compose config --format json`). */
export type ComposeConfig = Record<string, unknown>;

export interface EnvironmentUpSpec {
  project: string;
  missionId: string;
  taskId: string;
  config: ComposeConfig;
  entry: { service: string; port: number };
  hostPort: number;
  expiresAtMs: number;
  gatewayImage: string;
}

export interface EnvironmentInfo {
  project: string;
  missionId: string;
  hostPort: number;
  expiresAtMs: number;
}

/** Environnements de recette : compose d'une application sur un port et un projet dédiés. */
export interface EnvironmentDriver {
  /** Normalise et résout un compose sans rien exécuter ; `error` : texte du refus de compose. */
  normalizeCompose(compose: string): Promise<{ config: ComposeConfig } | { error: string }>;
  /** Démarre les services puis la passerelle qui publie `hostPort` ; défait tout en cas d'échec. */
  up(spec: EnvironmentUpSpec): Promise<void>;
  inspect(project: string): Promise<EnvironmentInfo | null>;
  /** Détruit services, réseaux, volumes et passerelle ; idempotent. */
  down(project: string): Promise<void>;
  list(): Promise<EnvironmentInfo[]>;
  /** `true` si le port de l'hôte peut être publié. */
  portAvailable(port: number): Promise<boolean>;
}

export interface SandboxDriver {
  readonly name: string;
  /** Vérifie que l'image de construction existe ; lève une erreur lisible sinon. */
  ensureImage(image: string): Promise<void>;
  createSession(spec: SessionSpec): Promise<SandboxSession>;
  /** Supprime les ressources de tâches abandonnées depuis plus de `olderThanMs` ; retourne leur nombre. */
  sweep(olderThanMs: number): Promise<number>;
  readonly environments: EnvironmentDriver;
}
