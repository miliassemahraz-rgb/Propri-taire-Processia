import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { RolesService } from '../auth/roles.service.js';
import { badRequest, forbidden, notFound } from '../common/errors.js';
import { loadEnv } from '../config/env.js';
import { DbService } from '../db/db.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { allows, NON_DELEGABLE_ROLES } from '../policy/permissions.js';

export interface DelegationRow {
  id: string;
  delegator_id: string;
  delegator_name: string;
  delegate_id: string;
  delegate_name: string;
  role_key: string;
  starts_at: Date;
  ends_at: Date;
  reason: string | null;
  revoked_at: Date | null;
}

/** Durée maximale d'une délégation : 90 jours. */
export const MAX_DELEGATION_MS = 90 * 24 * 3_600_000;

/**
 * Délégation temporaire d'un rôle. Le calcul des droits effectifs est dans `RolesService` : la
 * délégation n'agit que pendant sa fenêtre, tant qu'elle n'est pas révoquée et que le délégant
 * détient encore le rôle.
 */
@Injectable()
export class DelegationsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(RolesService) private readonly roles: RolesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  async create(
    auth: AuthContext,
    input: {
      delegateId: string;
      roleKey: string;
      startsAt: Date;
      endsAt: Date;
      reason?: string | undefined;
    },
  ): Promise<DelegationRow> {
    // Seuls les rôles propres se délèguent (pas de chaîne de délégations).
    const own = await this.roles.ownRoles(auth.userId);
    if (!own.includes(input.roleKey)) throw forbidden('ROLE_NOT_HELD');
    if ((NON_DELEGABLE_ROLES as readonly string[]).includes(input.roleKey))
      throw badRequest('ROLE_NOT_DELEGABLE');
    if (input.endsAt <= input.startsAt) throw badRequest('INVALID_PERIOD');
    if (input.endsAt.getTime() - input.startsAt.getTime() > MAX_DELEGATION_MS)
      throw badRequest('PERIOD_TOO_LONG');
    if (input.delegateId === auth.userId) throw badRequest('INVALID_DELEGATE');
    const delegate = await this.db.one<{ kind: string; active: boolean; email: string }>(
      'SELECT kind, active, email FROM users WHERE id = $1',
      [input.delegateId],
    );
    if (delegate === undefined || !delegate.active || delegate.kind !== 'internal')
      throw badRequest('INVALID_DELEGATE');

    const created = await this.db.one<{ id: string }>(
      `INSERT INTO delegations (delegator_id, delegate_id, role_key, starts_at, ends_at, reason)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [
        auth.userId,
        input.delegateId,
        input.roleKey,
        input.startsAt,
        input.endsAt,
        input.reason ?? null,
      ],
    );
    const id = created?.id as string;
    await this.audit.record({
      actorId: auth.userId,
      action: 'delegation.created',
      entityType: 'delegation',
      entityId: id,
      details: { delegateId: input.delegateId, role: input.roleKey },
    });
    await this.notifications.notify(
      input.delegateId,
      'delegation_received',
      {
        delegator: auth.displayName,
        role: input.roleKey,
        endsAt: input.endsAt.toISOString().slice(0, 10),
      },
      {
        link: '/delegations',
        email: {
          template: 'delegation_received',
          params: {
            delegator: auth.displayName,
            role: input.roleKey,
            endsAt: input.endsAt.toISOString().slice(0, 10),
            link: `${loadEnv().WEB_PUBLIC_URL}/delegations`,
          },
        },
      },
    );
    const row = (await this.listFor(auth.userId)).find((candidate) => candidate.id === id);
    return row as DelegationRow;
  }

  /** Délégations données ou reçues par l'utilisateur. */
  listFor(userId: string): Promise<DelegationRow[]> {
    return this.db.query<DelegationRow>(
      `SELECT d.id, d.delegator_id, a.display_name AS delegator_name, d.delegate_id, b.display_name AS delegate_name,
              d.role_key, d.starts_at, d.ends_at, d.reason, d.revoked_at
       FROM delegations d JOIN users a ON a.id = d.delegator_id JOIN users b ON b.id = d.delegate_id
       WHERE d.delegator_id = $1 OR d.delegate_id = $1 ORDER BY d.starts_at DESC`,
      [userId],
    );
  }

  async revoke(auth: AuthContext, id: string): Promise<void> {
    const row = await this.db.one<{ delegator_id: string }>(
      'SELECT delegator_id FROM delegations WHERE id = $1',
      [id],
    );
    if (row === undefined) throw notFound();
    // Le délégant révoque la sienne ; l'administrateur peut révoquer n'importe laquelle.
    if (row.delegator_id !== auth.userId && !allows(auth.roles, 'user.manage')) throw notFound();
    await this.db.query(
      'UPDATE delegations SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1',
      [id],
    );
    await this.audit.record({
      actorId: auth.userId,
      action: 'delegation.revoked',
      entityType: 'delegation',
      entityId: id,
    });
  }
}
