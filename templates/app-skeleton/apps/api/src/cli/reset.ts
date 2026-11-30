import pg from 'pg';
import { bootstrap } from '../bootstrap.js';
import { loadEnv } from '../config/env.js';

/**
 * `pnpm db:reset` : vide le schéma `public` de la base du squelette, puis migre. Refuse en
 * production et refuse une base qui n'est pas locale.
 */
const env = loadEnv();
const url = new URL(env.DATABASE_URL);
if (
  env.NODE_ENV === 'production' ||
  !['localhost', '127.0.0.1', 'postgres'].includes(url.hostname)
) {
  console.error('Refus : la réinitialisation ne vise qu’une base locale hors production.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
try {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const result = await bootstrap(pool);
  console.info(`Base réinitialisée (${result.migrations.length} migrations).`);
} finally {
  await pool.end();
}
