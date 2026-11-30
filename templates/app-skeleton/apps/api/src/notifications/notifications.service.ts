import { Inject, Injectable } from '@nestjs/common';
import { notFound } from '../common/errors.js';
import { DbService } from '../db/db.service.js';
import { EmailService } from './email.service.js';

export type NotificationKind =
  'case_assigned' | 'document_uploaded' | 'delegation_received' | 'case_closed';

export interface NotifyOptions {
  caseId?: string;
  /** Chemin relatif dans l'application (`/dossiers/<id>`). */
  link?: string;
  /** Gabarit de courriel à envoyer en plus de la notification ; aucun courriel si absent. */
  email?: { template: string; params: Record<string, string> };
}

export interface NotificationRow {
  id: string;
  kind: NotificationKind;
  params: Record<string, string>;
  link: string | null;
  case_id: string | null;
  created_at: Date;
  read_at: Date | null;
}

/** Centre de notifications : une ligne par notification, un courriel facultatif en file. */
@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(EmailService) private readonly email: EmailService,
  ) {}

  async notify(
    userId: string,
    kind: NotificationKind,
    params: Record<string, string>,
    options: NotifyOptions = {},
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO notifications (user_id, case_id, kind, params, link) VALUES ($1, $2, $3, $4, $5)`,
      [userId, options.caseId ?? null, kind, JSON.stringify(params), options.link ?? null],
    );
    if (options.email !== undefined) {
      const user = await this.db.one<{ email: string; active: boolean }>(
        'SELECT email, active FROM users WHERE id = $1',
        [userId],
      );
      if (user?.active) {
        await this.email.enqueue(userId, user.email, options.email.template, options.email.params);
      }
    }
  }

  list(userId: string, limit = 50): Promise<NotificationRow[]> {
    return this.db.query<NotificationRow>(
      `SELECT id, kind, params, link, case_id, created_at, read_at
       FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
  }

  async unreadCount(userId: string): Promise<number> {
    const row = await this.db.one<{ n: string }>(
      'SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
      [userId],
    );
    return Number(row?.n ?? 0);
  }

  async markRead(userId: string, id: string): Promise<void> {
    const rows = await this.db.query(
      'UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, userId],
    );
    if (rows.length === 0) throw notFound();
  }

  async markAllRead(userId: string): Promise<void> {
    await this.db.query(
      'UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL',
      [userId],
    );
  }
}
