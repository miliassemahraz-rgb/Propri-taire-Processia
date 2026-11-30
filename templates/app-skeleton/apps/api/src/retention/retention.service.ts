import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { SessionsService } from '../auth/sessions.service.js';
import { badRequest, notFound } from '../common/errors.js';
import { DbService } from '../db/db.service.js';
import { StorageService } from '../documents/storage.service.js';

/**
 * Tables cloisonnées par `case_id`, dans l'ordre de suppression lors de la purge d'un dossier.
 * Toute nouvelle table qui porte un `case_id` DOIT être ajoutée ici : `retention.int.test.ts`
 * échoue sinon. (`audit_log` garde son `case_id` sans clé étrangère : la trace de la purge reste.)
 */
export const PURGE_ORDER = ['notifications', 'documents', 'case_assignments'] as const;

/** Tables portant un `case_id` qui ne sont pas purgées avec le dossier (justification obligatoire). */
export const PURGE_EXEMPT: Record<string, string> = {
  audit_log: 'Journal de traçabilité en ajout seul : purgé par sa propre durée de conservation.',
};

export const RETENTION_ENTITIES = ['closed_cases', 'audit_log', 'notifications'] as const;

export interface PurgeSummary {
  reference: string;
  objectsDeleted: number;
}

@Injectable()
export class RetentionService {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  policies(): Promise<{ entity: string; months: number }[]> {
    return this.db.query('SELECT entity, months FROM retention_policies ORDER BY entity');
  }

  async setPolicy(actorId: string, entity: string, months: number): Promise<void> {
    if (!(RETENTION_ENTITIES as readonly string[]).includes(entity))
      throw badRequest('UNKNOWN_ENTITY');
    await this.db.query(
      `INSERT INTO retention_policies (entity, months) VALUES ($1, $2)
       ON CONFLICT (entity) DO UPDATE SET months = $2, updated_at = now()`,
      [entity, months],
    );
    await this.audit.record({
      actorId,
      action: 'retention.policy_changed',
      entityType: 'retention',
      entityId: entity,
      details: { months },
    });
  }

  /** Dossiers clos dont la durée de conservation est dépassée. */
  dueCases(
    now: Date = new Date(),
  ): Promise<{ id: string; reference: string; retention_until: Date }[]> {
    return this.db.query(
      `SELECT id, reference, retention_until FROM cases
       WHERE status = 'closed' AND retention_until IS NOT NULL AND retention_until <= $1 ORDER BY retention_until`,
      [now],
    );
  }

  /** Purge définitive d'un dossier : documents S3, lignes, puis une trace minimale dans le journal. */
  async purgeCase(
    actorId: string | null,
    caseId: string,
    confirmReference?: string,
  ): Promise<PurgeSummary> {
    const row = await this.db.one<{ reference: string }>(
      'SELECT reference FROM cases WHERE id = $1',
      [caseId],
    );
    if (row === undefined) throw notFound();
    if (confirmReference !== undefined && confirmReference !== row.reference) {
      throw badRequest('CONFIRMATION_MISMATCH');
    }
    const objectsDeleted = await this.storage.deletePrefix(`cases/${caseId}/`);
    await this.db.transaction(async (client) => {
      for (const table of PURGE_ORDER) {
        // Noms de tables issus de la constante PURGE_ORDER, jamais d'une entrée utilisateur.
        await client.query(`DELETE FROM ${table} WHERE case_id = $1`, [caseId]);
      }
      await client.query('DELETE FROM cases WHERE id = $1', [caseId]);
      await this.audit.record(
        {
          actorId,
          action: 'case.purged',
          entityType: 'case',
          entityId: caseId,
          caseId,
          details: { reference: row.reference, objectsDeleted },
        },
        client,
      );
    });
    return { reference: row.reference, objectsDeleted };
  }

  /** Passe de conservation du worker : dossiers échus, journal, notifications, sessions, courriels. */
  async runScheduled(
    now: Date = new Date(),
  ): Promise<{ cases: number; auditRows: number; notifications: number }> {
    let cases = 0;
    for (const due of await this.dueCases(now)) {
      await this.purgeCase(null, due.id);
      cases += 1;
    }
    const auditRows = await this.purgeAudit(now);
    const notifications = await this.db
      .query(
        `DELETE FROM notifications WHERE created_at < $1::timestamptz - ((SELECT months FROM retention_policies WHERE entity = 'notifications') || ' months')::interval RETURNING 1`,
        [now],
      )
      .then((rows) => rows.length);
    await this.sessions.deleteExpired();
    await this.db.query(
      `DELETE FROM email_outbox WHERE (sent_at < $1::timestamptz - interval '30 days') OR (abandoned_at < $1::timestamptz - interval '30 days')`,
      [now],
    );
    if (cases + auditRows + notifications > 0) {
      this.logger.log(
        `Conservation : ${cases} dossier(s), ${auditRows} ligne(s) de journal, ${notifications} notification(s)`,
      );
    }
    return { cases, auditRows, notifications };
  }

  /** Suppression des lignes de journal échues : seul chemin autorisé par le déclencheur SQL. */
  private async purgeAudit(now: Date): Promise<number> {
    return this.db.transaction(async (client) => {
      await client.query(`SELECT set_config('app.allow_audit_purge', 'on', true)`);
      const result = await client.query(
        `DELETE FROM audit_log WHERE at < $1::timestamptz - ((SELECT months FROM retention_policies WHERE entity = 'audit_log') || ' months')::interval`,
        [now],
      );
      return result.rowCount ?? 0;
    });
  }
}
