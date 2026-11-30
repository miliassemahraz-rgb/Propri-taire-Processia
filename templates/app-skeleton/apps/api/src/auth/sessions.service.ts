import { Inject, Injectable } from '@nestjs/common';
import { loadEnv } from '../config/env.js';
import { DbService } from '../db/db.service.js';
import type { AuthContext, SessionStage } from './auth-context.js';
import { randomToken, sha256Hex } from './crypto.js';

interface SessionRow {
  id_hash: string;
  stage: SessionStage;
  csrf_token: string;
  user_id: string;
  email: string;
  display_name: string;
  kind: 'internal' | 'external';
}

/** Durée de vie d'une session partielle (étape TOTP) : 10 minutes. */
const PARTIAL_TTL_MS = 10 * 60 * 1000;

@Injectable()
export class SessionsService {
  constructor(@Inject(DbService) private readonly db: DbService) {}

  /** Crée une session et renvoie le jeton à poser dans le cookie (seule son empreinte est stockée). */
  async create(userId: string, stage: SessionStage): Promise<{ token: string; csrfToken: string }> {
    const token = randomToken();
    const csrfToken = randomToken(24);
    const ttl = stage === 'full' ? loadEnv().SESSION_TTL_HOURS * 3_600_000 : PARTIAL_TTL_MS;
    await this.db.query(
      `INSERT INTO sessions (id_hash, user_id, stage, csrf_token, expires_at)
       VALUES ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval)`,
      [sha256Hex(token), userId, stage, csrfToken, String(ttl)],
    );
    return { token, csrfToken };
  }

  /** Session valide et utilisateur actif ; les rôles effectifs sont ajoutés par l'appelant. */
  async resolve(token: string): Promise<Omit<AuthContext, 'roles'> | null> {
    const hash = sha256Hex(token);
    const row = await this.db.one<SessionRow>(
      `SELECT s.id_hash, s.stage, s.csrf_token, u.id AS user_id, u.email, u.display_name, u.kind
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id_hash = $1 AND s.expires_at > now() AND u.active`,
      [hash],
    );
    if (row === undefined) return null;
    return {
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      kind: row.kind,
      stage: row.stage,
      sessionHash: row.id_hash,
      csrfToken: row.csrf_token,
    };
  }

  async destroy(sessionHash: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE id_hash = $1', [sessionHash]);
  }

  /** Révoque toutes les sessions d'un utilisateur (mot de passe changé, compte désactivé…). */
  async destroyAllOf(userId: string, exceptHash?: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2', [
      userId,
      exceptHash ?? '',
    ]);
  }

  async deleteExpired(): Promise<number> {
    const rows = await this.db.query('DELETE FROM sessions WHERE expires_at <= now() RETURNING 1');
    return rows.length;
  }
}
