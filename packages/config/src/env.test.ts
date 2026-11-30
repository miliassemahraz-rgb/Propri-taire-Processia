import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgres://processia:processia@localhost:5432/processia',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'processia',
  S3_SECRET_KEY: 'processia-secret',
  SESSION_SECRET: 'x'.repeat(32),
  MASTER_KEY: 'm'.repeat(32),
  COLLAB_JWT_SECRET: 'y'.repeat(32),
};

describe('loadEnv', () => {
  it('applique les valeurs par défaut', () => {
    const env = loadEnv(valid);
    expect(env.API_PORT).toBe(3001);
    expect(env.AI_PROVIDER).toBe('fake');
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it('refuse un secret trop court et nomme la variable', () => {
    expect(() => loadEnv({ ...valid, SESSION_SECRET: 'court' })).toThrow(/SESSION_SECRET/);
  });

  it('refuse une configuration sans base de données', () => {
    const { DATABASE_URL: _omitted, ...rest } = valid;
    expect(() => loadEnv(rest)).toThrow(/DATABASE_URL/);
  });

  it('admet la limite de débit des tests et la refuse en production', () => {
    expect(loadEnv(valid).AUTH_RATE_LIMIT_PER_MINUTE).toBeUndefined();
    expect(
      loadEnv({ ...valid, AUTH_RATE_LIMIT_PER_MINUTE: '600' }).AUTH_RATE_LIMIT_PER_MINUTE,
    ).toBe(600);
    expect(() => loadEnv({ ...valid, AUTH_RATE_LIMIT_PER_MINUTE: '0' })).toThrow(
      /AUTH_RATE_LIMIT_PER_MINUTE/,
    );
    expect(() =>
      loadEnv({
        ...valid,
        NODE_ENV: 'production',
        DATABASE_OWNER_URL: 'postgres://o:o@db:5432/processia',
        AUTH_RATE_LIMIT_PER_MINUTE: '600',
      }),
    ).toThrow(/réservée aux tests/);
  });

  it('refuse les secrets de démonstration en production, sauf autorisation explicite', () => {
    const production = {
      ...valid,
      NODE_ENV: 'production',
      DATABASE_OWNER_URL: 'postgres://o:o@db:5432/processia',
      SESSION_SECRET: 'dev-only-session-secret-change-me-0000',
    };
    expect(() => loadEnv(production)).toThrow(/SESSION_SECRET/);
    expect(() => loadEnv({ ...production, ALLOW_DEMO_SECRETS: 'true' })).not.toThrow();
    // Hors production, les valeurs de développement restent permises.
    expect(() => loadEnv({ ...production, NODE_ENV: 'development' })).not.toThrow();
    expect(() => loadEnv({ ...production, SESSION_SECRET: 'z'.repeat(40) })).not.toThrow();
  });
});
