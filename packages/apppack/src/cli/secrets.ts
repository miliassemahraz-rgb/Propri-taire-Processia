import { randomBytes, randomInt } from 'node:crypto';
import { open } from 'node:fs/promises';

export interface InstallEnvOptions {
  appName: string;
  adminEmail: string;
  webPort: number;
  webBind: string;
  publicUrl: string;
  smtpHost: string | null;
  smtpPort: number;
  mailpit: boolean;
}

const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.!*+';

/** Mot de passe d'au moins 24 caractères, avec majuscule, minuscule, chiffre et symbole. */
export function randomPassword(length = 24): string {
  for (;;) {
    let value = '';
    for (let i = 0; i < length; i += 1)
      value += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
    if (
      /[A-Z]/.test(value) &&
      /[a-z]/.test(value) &&
      /[0-9]/.test(value) &&
      /[-_.!*+]/.test(value)
    ) {
      return value;
    }
  }
}

/** Secret opaque (43 caractères) ; ne commence jamais par un préfixe de démonstration. */
export function randomSecret(): string {
  for (;;) {
    const value = randomBytes(32).toString('base64url');
    if (!/^(dev-only-|demo-)/.test(value)) return value;
  }
}

function clean(value: string): string {
  return value.replace(/[\r\n"'`$#\\]/g, '').trim();
}

/** Contenu du `.env` : secrets aléatoires propres à la machine (jamais lus d'un fichier du paquet). */
export function generateEnv(options: InstallEnvOptions): Record<string, string> {
  const postgresPassword = randomBytes(24).toString('hex');
  const s3Secret = randomSecret();
  const appName = clean(options.appName) || 'Application';
  const https = options.publicUrl.startsWith('https://');
  const env: Record<string, string> = {
    APP_NAME: appName,
    POSTGRES_PASSWORD: postgresPassword,
    DATABASE_URL: `postgres://app:${postgresPassword}@postgres:5432/app`,
    S3_ENDPOINT: 'http://minio:9000',
    S3_REGION: 'us-east-1',
    S3_ACCESS_KEY: `app${randomBytes(6).toString('hex')}`,
    S3_SECRET_KEY: s3Secret,
    S3_FORCE_PATH_STYLE: 'true',
    S3_BUCKET_DOCUMENTS: 'app-documents',
    SMTP_HOST: options.smtpHost ?? 'mailpit',
    SMTP_PORT: String(options.smtpHost === null ? 1025 : options.smtpPort),
    SMTP_SECURE: 'false',
    SMTP_USER: '',
    SMTP_PASSWORD: '',
    MAIL_FROM: `${appName} <no-reply@application.local>`,
    SESSION_SECRET: randomSecret(),
    MASTER_KEY: randomSecret(),
    BOOTSTRAP_ADMIN_EMAIL: options.adminEmail,
    BOOTSTRAP_ADMIN_PASSWORD: randomPassword(),
    WEB_PUBLIC_URL: options.publicUrl,
    COOKIE_SECURE: https ? 'true' : 'false',
    WEB_BIND: options.webBind,
    WEB_HOST_PORT: String(options.webPort),
  };
  if (options.mailpit) env['COMPOSE_PROFILES'] = 'mailpit';
  return env;
}

/** Écrit le `.env` en lecture réservée au propriétaire ; refuse d'écraser un fichier existant. */
export async function writeEnvFile(path: string, env: Record<string, string>): Promise<void> {
  const header =
    '# Créé par processia-app install : secrets propres à cette machine.\n# Ne jamais committer ni partager ce fichier.\n';
  const body = Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(`${header}${body}\n`);
  } finally {
    await handle.close();
  }
}

export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match !== null) env[match[1] as string] = match[2] as string;
  }
  return env;
}

/** Valeurs à masquer dans toute sortie : mots de passe, secrets et clés. */
export function secretValues(env: Record<string, string>): string[] {
  return Object.entries(env)
    .filter(([key, value]) => /PASSWORD|SECRET|_KEY$/.test(key) && value.length >= 8)
    .map(([, value]) => value);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('***');
  return out;
}
