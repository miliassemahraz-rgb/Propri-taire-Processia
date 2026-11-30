import { Inject, Injectable } from '@nestjs/common';
import { DbService, type Queryable } from '../db/db.service.js';

export interface AuditEntry {
  actorId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  caseId?: string | null;
  /** Identifiants et codes seulement : jamais de contenu, de courriel ni de jeton. */
  details?: Record<string, unknown>;
}

export interface AuditRow {
  id: string;
  at: Date;
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  case_id: string | null;
  details: Record<string, unknown>;
}

/** Journal de traçabilité en ajout seul (le déclencheur SQL interdit toute modification). */
@Injectable()
export class AuditService {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  /** Écrit une ligne ; passer `client` pour l'inclure dans la transaction de l'action tracée. */
  async record(entry: AuditEntry, client: Queryable = this.db.pool): Promise<void> {
    await client.query(
      `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, case_id, details)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        entry.actorId ?? null,
        entry.action,
        entry.entityType ?? null,
        entry.entityId ?? null,
        entry.caseId ?? null,
        JSON.stringify(entry.details ?? {}),
      ],
    );
  }

  async list(limit: number, beforeId?: string): Promise<AuditRow[]> {
    return this.db.query<AuditRow>(
      `SELECT a.id::text, a.at, a.actor_id, u.display_name AS actor_name, a.action,
              a.entity_type, a.entity_id, a.case_id, a.details
       FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id
       WHERE ($2::bigint IS NULL OR a.id < $2::bigint)
       ORDER BY a.id DESC LIMIT $1`,
      [limit, beforeId ?? null],
    );
  }
}
