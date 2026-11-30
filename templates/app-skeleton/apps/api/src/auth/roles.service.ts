import { Inject, Injectable } from '@nestjs/common';
import { DbService } from '../db/db.service.js';

/** Calcul des rôles effectifs d'un utilisateur : rôles propres et délégations en cours. */
@Injectable()
export class RolesService {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  async ownRoles(userId: string): Promise<string[]> {
    const rows = await this.db.query<{ role_key: string }>(
      'SELECT role_key FROM user_roles WHERE user_id = $1 ORDER BY role_key',
      [userId],
    );
    return rows.map((row) => row.role_key);
  }

  /**
   * Rôles reçus par délégation : seulement si la délégation est en cours, non révoquée, et si le
   * délégant détient encore le rôle et que son compte est actif.
   */
  async delegatedRoles(userId: string, now: Date = new Date()): Promise<string[]> {
    const rows = await this.db.query<{ role_key: string }>(
      `SELECT DISTINCT d.role_key
       FROM delegations d
       JOIN users delegator ON delegator.id = d.delegator_id AND delegator.active
       JOIN user_roles ur ON ur.user_id = d.delegator_id AND ur.role_key = d.role_key
       WHERE d.delegate_id = $1 AND d.revoked_at IS NULL AND d.starts_at <= $2 AND d.ends_at > $2`,
      [userId, now],
    );
    return rows.map((row) => row.role_key);
  }

  async effectiveRoles(userId: string, now: Date = new Date()): Promise<string[]> {
    const [own, delegated] = await Promise.all([
      this.ownRoles(userId),
      this.delegatedRoles(userId, now),
    ]);
    return [...new Set([...own, ...delegated])].sort();
  }
}
