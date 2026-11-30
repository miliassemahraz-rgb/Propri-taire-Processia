import type pg from 'pg';
import { hashPassword } from './auth/passwords.js';
import { loadEnv } from './config/env.js';
import { migrate } from './db/migrate.js';

/**
 * Migrations puis création du premier administrateur (variables `BOOTSTRAP_ADMIN_*`) si aucun
 * administrateur n'existe. Idempotent : sans effet quand il y en a déjà un.
 */
export async function bootstrap(
  pool: pg.Pool,
): Promise<{ migrations: string[]; adminCreated: boolean }> {
  const migrations = await migrate(pool);
  const env = loadEnv();
  if (env.BOOTSTRAP_ADMIN_EMAIL === undefined || env.BOOTSTRAP_ADMIN_PASSWORD === undefined) {
    return { migrations, adminCreated: false };
  }
  const existing = await pool.query(`SELECT 1 FROM user_roles WHERE role_key = 'admin' LIMIT 1`);
  if ((existing.rowCount ?? 0) > 0) return { migrations, adminCreated: false };

  const hash = await hashPassword(env.BOOTSTRAP_ADMIN_PASSWORD);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query<{ id: string }>(
      `INSERT INTO users (email, display_name, kind, password_hash) VALUES ($1, 'Administrateur', 'internal', $2) RETURNING id`,
      [env.BOOTSTRAP_ADMIN_EMAIL, hash],
    );
    const id = created.rows[0]?.id as string;
    await client.query(`INSERT INTO user_roles (user_id, role_key) VALUES ($1, 'admin')`, [id]);
    await client.query(
      `INSERT INTO audit_log (actor_id, action, entity_type, entity_id) VALUES ($1::uuid, 'user.bootstrapped', 'user', $2)`,
      [id, id],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return { migrations, adminCreated: true };
}
