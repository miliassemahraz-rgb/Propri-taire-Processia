import { z } from 'zod';

/**
 * Variables d'environnement : seule porte d'entrée de la configuration.
 * Toute nouvelle variable est ajoutée ici ET à `.env.example`.
 */
const boolean = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_NAME: z.string().min(1).default('Application'),
  APP_VERSION: z.string().min(1).default('1.0.0'),
  DATABASE_URL: z.string().min(1),
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: boolean,
  S3_BUCKET_DOCUMENTS: z.string().min(1).default('app-documents'),
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: boolean,
  SMTP_USER: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  MAIL_FROM: z.string().min(3),
  SESSION_SECRET: z.string().min(32),
  MASTER_KEY: z.string().min(32),
  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(12).optional(),
  WEB_PUBLIC_URL: z.string().url().default('http://localhost:53000'),
  /** Cookie `Secure` : vrai par défaut en production (à désactiver pour une démonstration en http). */
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  /** Autorise les secrets de démonstration en production (démonstration locale uniquement). */
  ALLOW_DEMO_SECRETS: boolean,
  /** Port de la sonde de santé du worker (vivacité seulement, aucune donnée). */
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(53002),
  API_PORT: z.coerce.number().int().positive().default(53001),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(20),
  /** Durée maximale d'une session, en heures. */
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(12),
  /** Taille maximale d'un document déposé, en Mo. */
  DOCUMENT_MAX_MB: z.coerce.number().int().positive().default(25),
});

export type Env = z.infer<typeof schema>;

/** Secrets de démonstration, refusés en production. */
const DEMO_PREFIXES = ['dev-only-', 'demo-'];

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    const names = result.error.issues.map((issue) => issue.path.join('.')).join(', ');
    // Jamais la valeur : seulement le nom des variables invalides.
    throw new Error(`Configuration invalide : ${names}`);
  }
  const env = result.data;
  if (env.NODE_ENV === 'production' && !env.ALLOW_DEMO_SECRETS) {
    const demo = [env.SESSION_SECRET, env.MASTER_KEY].some((secret) =>
      DEMO_PREFIXES.some((prefix) => secret.startsWith(prefix)),
    );
    if (demo) throw new Error('Configuration invalide : secrets de démonstration en production');
  }
  return env;
}

let cached: Env | undefined;

export function loadEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Réservé aux tests : oublie la configuration lue. */
export function resetEnvCache(): void {
  cached = undefined;
}
