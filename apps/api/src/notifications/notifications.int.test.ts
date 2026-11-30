import { loadEnv } from '@processia/config/env';
import {
  closeDb,
  createDb,
  notifications,
  resetTestDatabase,
  resolveDbUrls,
  seedDevelopment,
  SEED_IDS,
  withoutMission,
  type Database,
} from '@processia/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MailService } from '../auth/services.js';
import {
  EMAIL_MAX_ATTEMPTS,
  EMAIL_RETRY_BASE_MS,
  emailRetryDelayMs,
  NotificationsService,
} from './notifications.service.js';

// Intégration WP-27 (constat WP-16, PO-143) : exige `pnpm services:up` (PostgreSQL). Un courriel
// dont l'envoi échoue est repris avec un délai croissant, puis abandonné après un nombre borné
// d'essais ; un envoi réussi n'est jamais répété.

const urls = resolveDbUrls(process.env, { test: true });
let db: Database;

/** Faux transport : échoue `failures` fois, puis réussit ; garde la trace des envois. */
class FlakyMail {
  attempts = 0;
  sent: string[] = [];
  constructor(public failures: number) {}
  async send(to: string): Promise<void> {
    this.attempts += 1;
    if (this.attempts <= this.failures) throw new Error('SMTP indisponible');
    this.sent.push(to);
  }
}

function serviceWith(mail: FlakyMail): NotificationsService {
  const env = loadEnv({ ...process.env, AI_PROVIDER_OVERRIDE: 'fake' });
  return new NotificationsService(db, env, mail as unknown as MailService);
}

async function insertPending(): Promise<string> {
  const [row] = await withoutMission(db, (tx) =>
    tx
      .insert(notifications)
      .values({
        userId: SEED_IDS.validator,
        missionId: SEED_IDS.mission,
        kind: 'submission.submitted',
        payload: { kindLabel: 'Dossier', version: 1, round: 1 },
        emailPending: true,
      })
      .returning({ id: notifications.id }),
  );
  return (row as { id: string }).id;
}

async function state(id: string) {
  const [row] = await withoutMission(db, (tx) =>
    tx.select().from(notifications).where(eq(notifications.id, id)),
  );
  return row as typeof notifications.$inferSelect;
}

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  db = createDb(urls.app);
}, 60_000);

afterAll(async () => {
  await closeDb(db);
});

describe('reprise des courriels non envoyés', () => {
  it('le délai double à chaque échec', () => {
    expect(emailRetryDelayMs(1)).toBe(EMAIL_RETRY_BASE_MS);
    expect(emailRetryDelayMs(2)).toBe(2 * EMAIL_RETRY_BASE_MS);
    expect(emailRetryDelayMs(4)).toBe(8 * EMAIL_RETRY_BASE_MS);
  });

  it('un échec est repris plus tard, pas avant le délai, puis réussit une seule fois', async () => {
    const mail = new FlakyMail(2);
    const service = serviceWith(mail);
    const id = await insertPending();
    const t0 = new Date('2030-01-01T10:00:00Z');

    expect(await service.dispatchPending(t0)).toBe(0);
    let row = await state(id);
    expect(row.emailPending).toBe(true);
    expect(row.emailAttempts).toBe(1);
    expect(row.emailNextAttemptAt?.getTime()).toBe(t0.getTime() + emailRetryDelayMs(1));

    // Avant l'échéance : aucun nouvel essai.
    expect(await service.dispatchPending(new Date(t0.getTime() + 1000))).toBe(0);
    expect(mail.attempts).toBe(1);

    // Deuxième essai : échoue encore, délai doublé.
    const t1 = new Date(t0.getTime() + emailRetryDelayMs(1));
    expect(await service.dispatchPending(t1)).toBe(0);
    row = await state(id);
    expect(row.emailAttempts).toBe(2);
    expect(row.emailNextAttemptAt?.getTime()).toBe(t1.getTime() + emailRetryDelayMs(2));

    // Troisième essai : réussit.
    const t2 = new Date(t1.getTime() + emailRetryDelayMs(2));
    expect(await service.dispatchPending(t2)).toBe(1);
    row = await state(id);
    expect(row.emailPending).toBe(false);
    expect(row.emailedAt?.getTime()).toBe(t2.getTime());
    expect(mail.sent).toEqual(['validateur@processia.local']);

    // Jamais renvoyé.
    expect(await service.dispatchPending(new Date(t2.getTime() + 24 * 3600_000))).toBe(0);
    expect(mail.sent).toHaveLength(1);
  });

  it('abandonne après le nombre borné d’essais', async () => {
    const mail = new FlakyMail(Number.POSITIVE_INFINITY);
    const service = serviceWith(mail);
    const id = await insertPending();
    let now = new Date('2030-02-01T10:00:00Z');
    for (let i = 0; i < EMAIL_MAX_ATTEMPTS + 3; i += 1) {
      await service.dispatchPending(now);
      now = new Date(now.getTime() + 24 * 3600_000);
    }
    const row = await state(id);
    expect(mail.attempts).toBe(EMAIL_MAX_ATTEMPTS);
    expect(row.emailAttempts).toBe(EMAIL_MAX_ATTEMPTS);
    expect(row.emailPending).toBe(false);
    expect(row.emailedAt).toBeNull();
  });
});
