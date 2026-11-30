import pg from 'pg';
import { bootstrap } from '../bootstrap.js';
import { loadEnv } from '../config/env.js';

/**
 * `pnpm db:seed` : données de démonstration (développement uniquement) : un administrateur et un
 * dossier. Idempotent.
 */
const env = loadEnv();
if (env.NODE_ENV === 'production') {
  console.error('Refus : le jeu de démonstration ne s’installe pas en production.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
try {
  await bootstrap(pool);
  await pool.query(
    `INSERT INTO cases (reference, title, app_version)
     SELECT 'DOS-DEMO', 'Dossier de démonstration', $1
     WHERE NOT EXISTS (SELECT 1 FROM cases WHERE reference = 'DOS-DEMO')`,
    [env.APP_VERSION],
  );
  console.info('Jeu de démonstration prêt.');
} finally {
  await pool.end();
}
