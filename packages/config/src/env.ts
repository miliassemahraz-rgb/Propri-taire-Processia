import { z } from 'zod';

/** Booléen lisible depuis une variable d'environnement ("true" / "false" / "1" / "0"). */
const envBoolean = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/**
 * Schéma de validation des variables d'environnement de Processia.
 * Toute variable lue par le code doit figurer ici ET dans `.env.example`.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Base de données
  DATABASE_URL: z.string().url(),
  // Rôles de WP-04 : migrations (propriétaire) et application (non propriétaire, soumis à la RLS).
  // DATABASE_URL reste le compte d'administration du cluster (amorçage des rôles, seed, tests).
  DATABASE_OWNER_URL: z.string().url().optional(),
  DATABASE_APP_URL: z.string().url().optional(),
  DATABASE_TEST_URL: z.string().url().optional(),

  // Stockage objet S3 (MinIO en local)
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  /**
   * Point d'accès S3 vu du navigateur, pour les URL présignées de téléchargement (WP-25). Absent :
   * `S3_ENDPOINT`. À renseigner quand l'API joint S3 par un nom interne (réseau docker).
   */
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_FORCE_PATH_STYLE: envBoolean.default(true),
  S3_BUCKET_SOURCES: z.string().min(1).default('processia-sources'),
  S3_BUCKET_ARTIFACTS: z.string().min(1).default('processia-artifacts'),

  // Courrier (Mailpit en local)
  SMTP_HOST: z.string().min(1).default('localhost'),
  SMTP_PORT: z.coerce.number().int().positive().default(1025),
  SMTP_FROM: z.string().min(1).default('Processia <no-reply@processia.local>'),

  // Services applicatifs
  WEB_PORT: z.coerce.number().int().positive().default(3000),
  API_PORT: z.coerce.number().int().positive().default(3001),
  COLLAB_PORT: z.coerce.number().int().positive().default(3002),
  API_URL: z.string().url().default('http://localhost:3001'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  /** URL WebSocket du serveur de coédition, telle que le navigateur doit s'y connecter (WP-10). */
  COLLAB_PUBLIC_URL: z
    .string()
    .regex(/^wss?:\/\//)
    .default('ws://localhost:3002'),

  // Secrets applicatifs (WP-05 et WP-10)
  SESSION_SECRET: z.string().min(32),
  COLLAB_JWT_SECRET: z.string().min(32),
  // Chiffrement au repos des clés API des fournisseurs IA (AES-256-GCM, WP-06)
  MASTER_KEY: z.string().min(32),

  // Couche IA (WP-09) : fournisseur factice par défaut
  AI_PROVIDER: z.enum(['fake', 'anthropic']).default('fake'),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  /** Force le fournisseur factice, en test et en développement (spec 4.1). */
  AI_PROVIDER_OVERRIDE: z.enum(['fake']).optional(),
  /** `1` : écrit les réponses réelles comme enregistrements rejouables (spec 4.2). */
  AI_RECORD: z.enum(['0', '1']).optional(),
  /** Dossier des enregistrements `<pipeline>/<inputHash>.json` du fournisseur factice. */
  AI_RECORDINGS_DIR: z.string().min(1).optional(),
  /** URL de base de l'API du fournisseur (serveur simulé en test) ; absente : API officielle. */
  AI_BASE_URL: z.string().url().optional(),
  /** Table de prix JSON (euros par million de jetons) pour l'estimation du coût. */
  AI_PRICE_TABLE: z.string().min(2).optional(),

  /**
   * Autorise les secrets de démonstration en production (`docker-compose.prod.yml`, WP-25). Sans
   * lui, un secret qui contient « dev-only » ou « demo-only » arrête le démarrage en production.
   */
  ALLOW_DEMO_SECRETS: envBoolean.default(false),

  // Journalisation pino (WP-25) : niveau minimal des messages écrits sur la sortie standard.
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /**
   * Limite d'appels par minute et par adresse sur `/auth/*` (WP-26). Absent : 30. Réservée aux
   * environnements de test (E2E, acceptation) ; `loadEnv` la refuse en production.
   */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).optional(),

  // Runner (WP-32, ADR 0042) : exécution du code généré dans un bac à sable.
  /** Pilote du bac à sable : `docker` (développement) ; `kubernetes` est prévu pour WP-41. */
  RUNNER_DRIVER: z.enum(['docker', 'kubernetes']).default('docker'),
  /** Image de construction (Node, pnpm, Chromium) : voir `apps/runner/image/Dockerfile`. */
  RUNNER_IMAGE: z.string().min(1).default('processia-runner-build:1'),
  /** Préfixe des conteneurs, réseaux et projets du runner (les tests utilisent `runner-test-`). */
  RUNNER_RESOURCE_PREFIX: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,30}-$/)
    .default('runner-'),
  /** Registre npm en amont du miroir en liste blanche. */
  RUNNER_NPM_UPSTREAM: z.string().url().default('https://registry.npmjs.org'),
  /** Liste blanche des dépendances ; absent : `apps/runner/allowlist/dependencies.json`. */
  RUNNER_ALLOWLIST_PATH: z.string().min(1).optional(),
  /** Tâches exécutées en parallèle par ce processus. */
  RUNNER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  /** Accepte une source `local` (chemin de l'hôte) : développement et tests seulement. */
  RUNNER_ALLOW_LOCAL_SOURCES: envBoolean.default(false),
  RUNNER_POSTGRES_IMAGE: z.string().min(1).default('postgres:17'),
  RUNNER_MINIO_IMAGE: z.string().min(1).default('pgsty/minio:RELEASE.2026-08-04T00-00-00Z'),
  /** Image de la passerelle qui publie le port d'un environnement de recette. */
  RUNNER_GATEWAY_IMAGE: z.string().min(1).default('node:22-bookworm-slim'),
  /** Préfixes d'images acceptés dans un compose de recette, séparés par des virgules. */
  RUNNER_RECETTE_IMAGE_PREFIXES: z
    .string()
    .min(1)
    .default('node:,postgres:,pgsty/minio,axllent/mailpit,processia-app-'),
  RUNNER_RECETTE_PORT_MIN: z.coerce.number().int().min(1024).max(65_535).default(18_000),
  RUNNER_RECETTE_PORT_MAX: z.coerce.number().int().min(1024).max(65_535).default(18_999),
  /** Durée de vie maximale d'un environnement de recette (secondes) : 4 heures par défaut. */
  RUNNER_RECETTE_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(14_400),

  // Agent de génération du code (WP-33, ADR 0046, ADR 0047).
  /** Plafond de coût IA d'une génération, en euros [PO-306]. Abaissé en test pour provoquer la pause. */
  APPGEN_BUDGET_EUR: z.coerce.number().positive().max(1000).default(20),
  /** Contrôles après écriture : `runner` (bac à sable) ; `simulated` (démonstration et E2E, refusé en production). */
  APPGEN_CHECKS: z.enum(['runner', 'simulated']).default('runner'),
  /** Squelette copié par une première génération ; absent : `templates/app-skeleton` du dépôt. */
  APPGEN_SKELETON_DIR: z.string().min(1).optional(),
  /** Durée maximale d'attente du rapport du runner pour un lot de contrôles, en secondes. */
  APPGEN_CHECK_WAIT_SECONDS: z.coerce.number().int().min(10).max(7200).default(3300),
  /** Durée maximale d'une exécution de l'agent (secondes) : passée, il enregistre l'échec TIMEOUT (relançable). */
  APPGEN_MAX_RUN_SECONDS: z.coerce.number().int().min(600).max(86_400).default(21_600),
  /**
   * Inactivité (secondes) au-delà de laquelle une génération active est tenue pour abandonnée.
   * Absent : attente maximale d'un lot de contrôles plus 30 minutes.
   */
  APPGEN_STALE_SECONDS: z.coerce.number().int().min(60).max(172_800).optional(),

  // Contrôles et relecture (WP-34, ADR 0050).
  /** Scénarios Playwright et axe-core du projet généré (`pnpm e2e`) dans le bac à sable : exige navigateur, base et temps [PO-413]. */
  APPGEN_CHECKS_E2E: envBoolean.default(false),
  /** Conformité au modèle : éléments couverts par le plan (`planned`) ou tout le modèle (`full`) [PO-411]. */
  APPGEN_CONFORMITY_SCOPE: z.enum(['planned', 'full']).default('planned'),

  // Paquet de l'application générée (WP-38, ADR 0054).
  /**
   * Clé privée Ed25519 (PEM PKCS#8, `\n` littéraux ou base64) qui signe les paquets. Jamais dans
   * git ni dans les journaux ; absente, la construction d'un paquet est refusée (503).
   */
  APP_PACKAGE_SIGNING_KEY: z.string().min(40).optional(),
  /** Images : `none` (construites à l'installation) ; `build` (docker build sur l'hôte du worker, puis export). */
  APP_PACKAGE_IMAGES: z.enum(['none', 'build']).default('none'),
  /** Joint PostgreSQL, MinIO et Mailpit au paquet (installation hors ligne) quand les images sont exportées. */
  APP_PACKAGE_INFRA_IMAGES: envBoolean.default(true),
  /** Dossier de travail du worker pour construire un paquet ; absent : dossier temporaire du système. */
  APP_PACKAGE_WORK_DIR: z.string().min(1).optional(),

  // Documentation de l'application (WP-40) : dossier des captures d'écran déposées par
  // `capture-docs` (`<dossier>/<mission>/<révision>/<rôle>/`). Absent : documentation sans captures.
  APP_DOCS_CAPTURES_DIR: z.string().min(1).optional(),

  // Export PDF (WP-15) : Chromium du worker. Absent : celui que Playwright a installé.
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

/** Variables qui portent un secret : jamais de valeur de démonstration en production. */
const SECRET_VARIABLES = [
  'SESSION_SECRET',
  'COLLAB_JWT_SECRET',
  'MASTER_KEY',
  'S3_SECRET_KEY',
] as const;
const DEMO_MARKER = /dev-only|demo-only|change-me|processia-dev-secret/i;

/**
 * Valide et retourne l'environnement. Lève une erreur lisible (variables en cause)
 * plutôt que de laisser l'application démarrer avec une configuration incomplète.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(racine)'} : ${issue.message}`)
      .join('\n');
    throw new Error(`Variables d'environnement invalides :\n${details}`);
  }
  const env = result.data;
  if (env.NODE_ENV === 'production' && env.AUTH_RATE_LIMIT_PER_MINUTE !== undefined) {
    throw new Error(
      'AUTH_RATE_LIMIT_PER_MINUTE est réservée aux tests : elle est refusée en production.',
    );
  }
  if (env.NODE_ENV === 'production' && env.APPGEN_CHECKS === 'simulated') {
    throw new Error(
      'APPGEN_CHECKS=simulated est réservée aux démonstrations : refusée en production.',
    );
  }
  if (env.NODE_ENV === 'production' && !env.ALLOW_DEMO_SECRETS) {
    const weak = SECRET_VARIABLES.filter((name) => DEMO_MARKER.test(env[name]));
    if (weak.length > 0) {
      throw new Error(
        `Secrets de démonstration refusés en production : ${weak.join(', ')}. ` +
          'Définir des valeurs aléatoires (voir docs/dev/RUNBOOK.md, « Images de production »).',
      );
    }
  }
  return env;
}
