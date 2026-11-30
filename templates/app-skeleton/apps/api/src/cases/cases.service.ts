import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { loadEnv } from '../config/env.js';
import { DbService } from '../db/db.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { seesAllCases } from '../policy/permissions.js';

export interface CaseRow {
  id: string;
  reference: string;
  title: string;
  status: 'open' | 'closed';
  process_key: string | null;
  app_version: string;
  created_at: Date;
  closed_at: Date | null;
  retention_until: Date | null;
}

const COLUMNS = `c.id, c.reference, c.title, c.status, c.process_key, c.app_version, c.created_at, c.closed_at, c.retention_until`;

/**
 * Registre des dossiers. Chaque dossier porte la version de l'application qui le traite
 * (`app_version`, spécification 5.3) : c'est ce champ que l'aiguillage des versions parallèles lira.
 *
 * Portée : `admin` et `manager` voient tous les dossiers ; les autres, ceux qui leur sont affectés.
 */
@Injectable()
export class CasesService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  list(auth: AuthContext): Promise<CaseRow[]> {
    if (seesAllCases(auth.roles)) {
      return this.db.query<CaseRow>(`SELECT ${COLUMNS} FROM cases c ORDER BY c.created_at DESC`);
    }
    return this.db.query<CaseRow>(
      `SELECT ${COLUMNS} FROM cases c JOIN case_assignments a ON a.case_id = c.id AND a.user_id = $1
       ORDER BY c.created_at DESC`,
      [auth.userId],
    );
  }

  /** Dossier visible de l'utilisateur ; 404 sinon (on ne révèle pas l'existence d'un dossier). */
  async get(auth: AuthContext, id: string): Promise<CaseRow> {
    const row = seesAllCases(auth.roles)
      ? await this.db.one<CaseRow>(`SELECT ${COLUMNS} FROM cases c WHERE c.id = $1`, [id])
      : await this.db.one<CaseRow>(
          `SELECT ${COLUMNS} FROM cases c JOIN case_assignments a ON a.case_id = c.id AND a.user_id = $2 WHERE c.id = $1`,
          [id, auth.userId],
        );
    if (row === undefined) throw notFound();
    return row;
  }

  async create(
    auth: AuthContext,
    input: { title: string; processKey?: string | undefined },
  ): Promise<CaseRow> {
    const env = loadEnv();
    const id = await this.db.transaction(async (client) => {
      const seq = await client.query<{ n: string }>(
        `SELECT nextval('case_reference_seq')::text AS n`,
      );
      const reference = `DOS-${String(seq.rows[0]?.n ?? '0').padStart(4, '0')}`;
      const created = await client.query<{ id: string }>(
        `INSERT INTO cases (reference, title, process_key, app_version, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [reference, input.title, input.processKey ?? null, env.APP_VERSION, auth.userId],
      );
      const caseId = created.rows[0]?.id as string;
      await client.query(
        'INSERT INTO case_assignments (case_id, user_id, assigned_by) VALUES ($1, $2, $2)',
        [caseId, auth.userId],
      );
      await this.audit.record(
        {
          actorId: auth.userId,
          action: 'case.created',
          entityType: 'case',
          entityId: caseId,
          caseId,
          details: { reference, appVersion: env.APP_VERSION },
        },
        client,
      );
      return caseId;
    });
    return this.get(auth, id);
  }

  async close(auth: AuthContext, id: string): Promise<CaseRow> {
    const current = await this.get(auth, id);
    if (current.status === 'closed') throw conflict('CASE_ALREADY_CLOSED');
    const policy = await this.db.one<{ months: number }>(
      `SELECT months FROM retention_policies WHERE entity = 'closed_cases'`,
    );
    await this.db.query(
      `UPDATE cases SET status = 'closed', closed_at = now(),
         retention_until = now() + ($2 || ' months')::interval WHERE id = $1`,
      [id, String(policy?.months ?? 120)],
    );
    await this.audit.record({
      actorId: auth.userId,
      action: 'case.closed',
      entityType: 'case',
      entityId: id,
      caseId: id,
    });
    for (const user of await this.assignees(id)) {
      if (user.id !== auth.userId) {
        await this.notifications.notify(
          user.id,
          'case_closed',
          { reference: current.reference },
          { caseId: id, link: `/dossiers/${id}` },
        );
      }
    }
    return this.get(auth, id);
  }

  assignees(
    caseId: string,
  ): Promise<{ id: string; display_name: string; kind: string; email: string }[]> {
    return this.db.query(
      `SELECT u.id, u.display_name, u.kind, u.email FROM case_assignments a JOIN users u ON u.id = a.user_id
       WHERE a.case_id = $1 AND u.active ORDER BY u.display_name`,
      [caseId],
    );
  }

  async assign(auth: AuthContext, caseId: string, userId: string): Promise<void> {
    const current = await this.get(auth, caseId);
    const user = await this.db.one<{ id: string; active: boolean }>(
      'SELECT id, active FROM users WHERE id = $1',
      [userId],
    );
    if (user === undefined || !user.active) throw badRequest('USER_NOT_FOUND');
    const inserted = await this.db.query(
      `INSERT INTO case_assignments (case_id, user_id, assigned_by) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING user_id`,
      [caseId, userId, auth.userId],
    );
    if (inserted.length === 0) return;
    await this.audit.record({
      actorId: auth.userId,
      action: 'case.assigned',
      entityType: 'case',
      entityId: caseId,
      caseId,
      details: { userId },
    });
    await this.notifications.notify(
      userId,
      'case_assigned',
      { reference: current.reference, title: current.title },
      {
        caseId,
        link: `/dossiers/${caseId}`,
        email: {
          template: 'case_assigned',
          params: {
            reference: current.reference,
            title: current.title,
            link: `${loadEnv().WEB_PUBLIC_URL}/dossiers/${caseId}`,
          },
        },
      },
    );
  }

  async unassign(auth: AuthContext, caseId: string, userId: string): Promise<void> {
    await this.get(auth, caseId);
    const removed = await this.db.query(
      'DELETE FROM case_assignments WHERE case_id = $1 AND user_id = $2 RETURNING user_id',
      [caseId, userId],
    );
    if (removed.length > 0) {
      await this.audit.record({
        actorId: auth.userId,
        action: 'case.unassigned',
        entityType: 'case',
        entityId: caseId,
        caseId,
        details: { userId },
      });
    }
  }

  /** Registre par version de l'application : base de l'aiguillage des versions parallèles. */
  registry(): Promise<{ app_version: string; status: string; count: number }[]> {
    return this.db.query(
      `SELECT app_version, status, count(*)::int AS count FROM cases GROUP BY app_version, status ORDER BY app_version, status`,
    );
  }
}
