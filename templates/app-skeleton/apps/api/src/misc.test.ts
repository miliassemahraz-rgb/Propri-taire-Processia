import { describe, expect, it, vi } from 'vitest';
import { parseEnv } from './config/env.js';
import { ALLOWED_MIME_TYPES, sanitizeFileName } from './documents/documents.service.js';
import { renderMail } from './notifications/mail-templates.js';
import { MAX_ATTEMPTS, RETRY_DELAYS_MS } from './notifications/email.service.js';
import { MIGRATIONS } from './db/migrations.js';
import { createRateLimiter } from './security.js';

const validEnv = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'a',
  S3_SECRET_KEY: 'b',
  SMTP_HOST: 'localhost',
  MAIL_FROM: 'App <a@b.fr>',
  SESSION_SECRET: 'x'.repeat(32),
  MASTER_KEY: 'y'.repeat(32),
};

describe('configuration', () => {
  it('lit les valeurs et applique les défauts', () => {
    const env = parseEnv(validEnv);
    expect(env.API_PORT).toBe(53001);
    expect(env.S3_FORCE_PATH_STYLE).toBe(false);
    expect(env.APP_VERSION).toBe('1.0.0');
  });

  it('nomme les variables invalides sans citer leurs valeurs', () => {
    expect(() =>
      parseEnv({ ...validEnv, SESSION_SECRET: 'court-secret-confidentiel' }),
    ).toThrowError(/SESSION_SECRET/);
    try {
      parseEnv({ ...validEnv, SESSION_SECRET: 'court-secret-confidentiel' });
    } catch (error) {
      expect(String(error)).not.toContain('court-secret-confidentiel');
    }
  });

  it('refuse les secrets de démonstration en production', () => {
    expect(() =>
      parseEnv({
        ...validEnv,
        NODE_ENV: 'production',
        SESSION_SECRET: 'dev-only-session-secret-change-me-0000',
      }),
    ).toThrowError(/démonstration/);
  });
});

describe('documents', () => {
  it('assainit les noms de fichiers', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('C:\\dossier\\facture.pdf')).toBe('facture.pdf');
    expect(sanitizeFileName('a"b<c>.pdf')).toBe('a_b_c_.pdf');
    expect(sanitizeFileName('x'.repeat(500))).toHaveLength(180);
    expect(sanitizeFileName('   ')).toBe('');
  });

  it('n’accepte ni le HTML ni les scripts', () => {
    expect(ALLOWED_MIME_TYPES.has('application/pdf')).toBe(true);
    expect(ALLOWED_MIME_TYPES.has('text/html')).toBe(false);
    expect(ALLOWED_MIME_TYPES.has('image/svg+xml')).toBe(false);
  });
});

describe('courriels', () => {
  it('rend un gabarit avec ses paramètres', () => {
    const mail = renderMail('case_assigned', {
      appName: 'App',
      link: 'http://x/dossiers/1',
      reference: 'DOS-1',
      title: 'T',
    });
    expect(mail.subject).toContain('DOS-1');
    expect(mail.text).toContain('http://x/dossiers/1');
  });

  it('reprend cinq fois au plus, avec des délais croissants', () => {
    expect(MAX_ATTEMPTS).toBe(5);
    expect([...RETRY_DELAYS_MS]).toEqual([30_000, 60_000, 120_000, 240_000]);
  });
});

describe('limiteur de débit', () => {
  it('bloque au-delà de la limite puis repart après la fenêtre', () => {
    let now = 0;
    const limiter = createRateLimiter(2, 1000, () => now);
    const next = vi.fn();
    const call = () => limiter({ ip: '1.2.3.4' }, { setHeader: vi.fn() } as never, next);
    call();
    call();
    expect(next).toHaveBeenLastCalledWith();
    call();
    expect(next.mock.calls[2]?.[0]).toBeDefined();
    now = 1500;
    call();
    expect(next).toHaveBeenLastCalledWith();
  });
});

describe('migrations', () => {
  it('ont des noms uniques et ordonnés', () => {
    const names = MIGRATIONS.map((migration) => migration.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(names);
  });

  it('le journal est protégé contre la modification', () => {
    const sql = MIGRATIONS.map((migration) => migration.sql).join('\n');
    expect(sql).toContain('audit_log_no_change');
    expect(sql).toContain('audit_log_no_truncate');
  });
});
