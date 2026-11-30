import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { loadEnv } from '../config/env.js';

export type Queryable = Pick<pg.Pool, 'query'>;

/**
 * Accès à PostgreSQL. Les requêtes sont toujours paramétrées (`$1`, `$2`…) : jamais de
 * concaténation de valeurs dans le SQL.
 */
@Injectable()
export class DbService implements OnModuleDestroy {
  readonly pool: pg.Pool;

  constructor() {
    this.pool = new pg.Pool({ connectionString: loadEnv().DATABASE_URL, max: 10 });
  }

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const result = await this.pool.query<T>(text, values);
    return result.rows;
  }

  async one<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T | undefined> {
    return (await this.query<T>(text, values))[0];
  }

  /** Exécute `work` dans une transaction ; annule tout si elle lève. */
  async transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const value = await work(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
