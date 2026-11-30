import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { SessionsService } from '../auth/sessions.service.js';
import { checkPasswordPolicy, hashPassword } from '../auth/passwords.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { DbService } from '../db/db.service.js';
import { EmailService } from '../notifications/email.service.js';

export interface UserSummary {
  id: string;
  email: string;
  display_name: string;
  kind: 'internal' | 'external';
  active: boolean;
  totp_enrolled: boolean;
  roles: string[];
  created_at: Date;
}

export interface CreateUserInput {
  email: string;
  displayName: string;
  kind: 'internal' | 'external';
  roles: string[];
  password: string;
}

const INTERNAL_ROLES = ['admin', 'manager', 'collaborator'];

@Injectable()
export class UsersService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(EmailService) private readonly email: EmailService,
  ) {}

  list(): Promise<UserSummary[]> {
    return this.db.query<UserSummary>(
      `SELECT u.id, u.email, u.display_name, u.kind, u.active, u.created_at,
              (u.totp_enrolled_at IS NOT NULL) AS totp_enrolled,
              COALESCE(array_agg(ur.role_key ORDER BY ur.role_key) FILTER (WHERE ur.role_key IS NOT NULL), '{}') AS roles
       FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id
       GROUP BY u.id ORDER BY u.created_at, u.email`,
    );
  }

  /** Liste réduite (identifiant et nom) pour les affectations et les délégations. */
  async directory(
    kind?: 'internal' | 'external',
  ): Promise<{ id: string; display_name: string; kind: string }[]> {
    return this.db.query(
      `SELECT id, display_name, kind FROM users WHERE active AND ($1::text IS NULL OR kind = $1) ORDER BY display_name`,
      [kind ?? null],
    );
  }

  /** Valide la cohérence type de compte / rôles : un client externe n'a que le rôle `client`. */
  private checkRoles(kind: 'internal' | 'external', roles: string[]): void {
    if (kind === 'external') {
      if (roles.length !== 1 || roles[0] !== 'client') throw badRequest('INVALID_ROLES');
      return;
    }
    if (roles.length === 0 || roles.some((role) => !INTERNAL_ROLES.includes(role))) {
      throw badRequest('INVALID_ROLES');
    }
  }

  async create(actorId: string, input: CreateUserInput): Promise<UserSummary> {
    this.checkRoles(input.kind, input.roles);
    const problem = checkPasswordPolicy(input.password);
    if (problem !== null) {
      throw badRequest(problem === 'too_short' ? 'PASSWORD_TOO_SHORT' : 'PASSWORD_COMPROMISED');
    }
    const existing = await this.db.one('SELECT 1 FROM users WHERE lower(email) = lower($1)', [
      input.email,
    ]);
    if (existing !== undefined) throw conflict('EMAIL_TAKEN');
    const passwordHash = await hashPassword(input.password);
    const id = await this.db.transaction(async (client) => {
      const created = await client.query<{ id: string }>(
        `INSERT INTO users (email, display_name, kind, password_hash) VALUES ($1, $2, $3, $4) RETURNING id`,
        [input.email, input.displayName, input.kind, passwordHash],
      );
      const userId = created.rows[0]?.id as string;
      for (const role of input.roles) {
        await client.query('INSERT INTO user_roles (user_id, role_key) VALUES ($1, $2)', [
          userId,
          role,
        ]);
      }
      await this.audit.record(
        {
          actorId,
          action: 'user.created',
          entityType: 'user',
          entityId: userId,
          details: { kind: input.kind, roles: input.roles },
        },
        client,
      );
      return userId;
    });
    await this.email.enqueue(id, input.email, 'account_created', {
      displayName: input.displayName,
    });
    return this.get(id);
  }

  async get(id: string): Promise<UserSummary> {
    const user = (await this.list()).find((candidate) => candidate.id === id);
    if (user === undefined) throw notFound();
    return user;
  }

  /** Nombre d'administrateurs actifs, hors `exceptId`. */
  private async otherActiveAdmins(exceptId: string): Promise<number> {
    const row = await this.db.one<{ n: string }>(
      `SELECT count(*)::text AS n FROM users u JOIN user_roles ur ON ur.user_id = u.id
       WHERE ur.role_key = 'admin' AND u.active AND u.id <> $1`,
      [exceptId],
    );
    return Number(row?.n ?? 0);
  }

  async update(
    actorId: string,
    id: string,
    patch: { displayName?: string; active?: boolean; roles?: string[] },
  ): Promise<UserSummary> {
    const current = await this.get(id);
    const roles = patch.roles ?? current.roles;
    const active = patch.active ?? current.active;
    this.checkRoles(current.kind, roles);
    const losesAdmin =
      current.roles.includes('admin') && (!roles.includes('admin') || !active) && current.active;
    if (losesAdmin && (await this.otherActiveAdmins(id)) === 0) throw conflict('LAST_ADMIN');
    if (id === actorId && (!active || !roles.includes('admin'))) throw conflict('SELF_LOCKOUT');

    await this.db.transaction(async (client) => {
      await client.query(
        'UPDATE users SET display_name = COALESCE($2, display_name), active = $3, updated_at = now() WHERE id = $1',
        [id, patch.displayName ?? null, active],
      );
      if (patch.roles !== undefined) {
        await client.query('DELETE FROM user_roles WHERE user_id = $1', [id]);
        for (const role of roles) {
          await client.query('INSERT INTO user_roles (user_id, role_key) VALUES ($1, $2)', [
            id,
            role,
          ]);
        }
      }
      await this.audit.record(
        {
          actorId,
          action: 'user.updated',
          entityType: 'user',
          entityId: id,
          details: { active, roles },
        },
        client,
      );
    });
    if (!active || patch.roles !== undefined) await this.sessions.destroyAllOf(id);
    return this.get(id);
  }

  /** Recommence l'enrôlement TOTP d'un collaborateur (appareil perdu). */
  async resetTotp(actorId: string, id: string): Promise<void> {
    const user = await this.get(id);
    if (user.kind !== 'internal') throw badRequest('TOTP_NOT_APPLICABLE');
    await this.db.query(
      'UPDATE users SET totp_secret_enc = NULL, totp_enrolled_at = NULL WHERE id = $1',
      [id],
    );
    await this.sessions.destroyAllOf(id);
    await this.audit.record({
      actorId,
      action: 'user.totp_reset',
      entityType: 'user',
      entityId: id,
    });
  }

  async resetPassword(actorId: string, id: string, password: string): Promise<void> {
    await this.get(id);
    const problem = checkPasswordPolicy(password);
    if (problem !== null)
      throw badRequest(problem === 'too_short' ? 'PASSWORD_TOO_SHORT' : 'PASSWORD_COMPROMISED');
    await this.db.query(
      'UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1',
      [id, await hashPassword(password)],
    );
    await this.sessions.destroyAllOf(id);
    await this.audit.record({
      actorId,
      action: 'user.password_reset',
      entityType: 'user',
      entityId: id,
    });
  }
}
