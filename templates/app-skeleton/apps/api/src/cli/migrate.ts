import pg from 'pg';
import { bootstrap } from '../bootstrap.js';
import { loadEnv } from '../config/env.js';

/** `pnpm db:migrate` : migrations, et premier administrateur si `BOOTSTRAP_ADMIN_*` est fourni. */
const pool = new pg.Pool({ connectionString: loadEnv().DATABASE_URL });
try {
  const result = await bootstrap(pool);
  console.info(`Migrations appliquées : ${result.migrations.length}`);
  if (result.adminCreated) console.info('Premier administrateur créé.');
} finally {
  await pool.end();
}
