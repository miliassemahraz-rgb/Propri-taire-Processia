import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { loadEnv } from '../config/env.js';
import { DbService } from '../db/db.service.js';
import { isMailTemplate, renderMail, type MailParams } from './mail-templates.js';

interface OutboxRow {
  id: string;
  to_email: string;
  template: string;
  params: Record<string, string>;
  attempts: number;
}

/** Délai avant la reprise après le n-ième échec (30 s, 1, 2 puis 4 minutes) ; abandon au cinquième. */
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Envoi des courriels de la boîte d'envoi, avec reprise. Le SMTP vient de la configuration. */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | undefined;

  constructor(@Inject(DbService) private readonly db: DbService) {}

  private transport(): Transporter {
    if (this.transporter === undefined) {
      const env = loadEnv();
      this.transporter = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        ...(env.SMTP_USER === '' ? {} : { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } }),
      });
    }
    return this.transporter;
  }

  /** Met un courriel en file (envoyé par le worker). */
  async enqueue(
    userId: string | null,
    toEmail: string,
    template: string,
    params: Record<string, string>,
  ): Promise<void> {
    await this.db.query(
      'INSERT INTO email_outbox (user_id, to_email, template, params) VALUES ($1, $2, $3, $4)',
      [userId, toEmail, template, JSON.stringify(params)],
    );
  }

  /** Envoie les courriels dus. Renvoie le nombre d'envois réussis. */
  async dispatchPending(now: Date = new Date()): Promise<number> {
    const env = loadEnv();
    const due = await this.db.query<OutboxRow>(
      `SELECT id, to_email, template, params, attempts FROM email_outbox
       WHERE sent_at IS NULL AND abandoned_at IS NULL AND next_attempt_at <= $1
       ORDER BY next_attempt_at LIMIT 20`,
      [now],
    );
    let sent = 0;
    for (const row of due) {
      // Réservation : un seul worker traite une ligne (mise à jour conditionnelle).
      const claimed = await this.db.query(
        `UPDATE email_outbox SET next_attempt_at = $2 WHERE id = $1 AND next_attempt_at <= $3 RETURNING id`,
        [row.id, new Date(now.getTime() + 60_000), now],
      );
      if (claimed.length === 0) continue;
      try {
        if (!isMailTemplate(row.template)) throw new Error('TEMPLATE_UNKNOWN');
        const params: MailParams = {
          appName: env.APP_NAME,
          link: env.WEB_PUBLIC_URL,
          ...row.params,
        };
        const mail = renderMail(row.template, params);
        await this.transport().sendMail({
          from: env.MAIL_FROM,
          to: row.to_email,
          subject: mail.subject,
          text: mail.text,
        });
        await this.db.query(
          'UPDATE email_outbox SET sent_at = now(), attempts = attempts + 1 WHERE id = $1',
          [row.id],
        );
        sent += 1;
      } catch (error) {
        await this.registerFailure(row, now, error);
      }
    }
    return sent;
  }

  private async registerFailure(row: OutboxRow, now: Date, error: unknown): Promise<void> {
    const attempts = row.attempts + 1;
    const code =
      error instanceof Error && 'code' in error
        ? String((error as { code: unknown }).code)
        : 'SEND_FAILED';
    const delay = RETRY_DELAYS_MS[attempts - 1];
    // Journal sans adresse ni texte : l'identifiant et le code de l'erreur seulement.
    this.logger.warn(`Courriel ${row.id} : échec ${attempts}/${MAX_ATTEMPTS} (${code})`);
    await this.db.query(
      `UPDATE email_outbox
       SET attempts = $2, last_error_code = $3, next_attempt_at = $4, abandoned_at = $5
       WHERE id = $1`,
      [
        row.id,
        attempts,
        code.slice(0, 40),
        new Date(now.getTime() + (delay ?? 0)),
        delay === undefined ? now : null,
      ],
    );
  }
}
