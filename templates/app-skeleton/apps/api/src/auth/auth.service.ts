import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { badRequest, forbidden, unauthorized } from '../common/errors.js';
import { loadEnv } from '../config/env.js';
import { DbService } from '../db/db.service.js';
import type { AuthContext } from './auth-context.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './passwords.js';
import { SessionsService } from './sessions.service.js';
import { generateTotpSecret, otpauthUri, verifyTotp } from './totp.js';

interface UserRow {
  id: string;
  email: string;
  display_name: string;
  kind: 'internal' | 'external';
  password_hash: string;
  totp_secret_enc: string | null;
  totp_enrolled_at: Date | null;
  active: boolean;
  failed_logins: number;
  locked_until: Date | null;
}

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;

/** Empreinte factice : la durée d'une connexion ne révèle pas l'existence d'un compte. */
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm8';

export interface LoginResult {
  stage: 'totp_enrol' | 'totp_verify' | 'full';
  token: string;
  csrfToken: string;
}

/**
 * Connexion [PO-314] : les collaborateurs (`internal`) passent par le mot de passe puis le TOTP ;
 * les clients externes (`external`) par le mot de passe seul, avec un accès limité à leurs dossiers.
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(SessionsService) private readonly sessions: SessionsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async login(email: string, password: string): Promise<LoginResult> {
    const user = await this.db.one<UserRow>('SELECT * FROM users WHERE lower(email) = lower($1)', [
      email,
    ]);
    if (user === undefined) {
      await verifyPassword(DUMMY_HASH, password);
      await this.audit.record({ action: 'auth.login_failed', details: { reason: 'unknown' } });
      throw unauthorized('INVALID_CREDENTIALS');
    }
    if (user.locked_until !== null && user.locked_until > new Date()) {
      await this.audit.record({ actorId: user.id, action: 'auth.login_blocked' });
      throw forbidden('ACCOUNT_LOCKED');
    }
    const ok = await verifyPassword(user.password_hash, password);
    if (!ok || !user.active) {
      if (!ok) await this.registerFailure(user);
      else
        await this.audit.record({
          actorId: user.id,
          action: 'auth.login_failed',
          details: { reason: 'inactive' },
        });
      throw unauthorized('INVALID_CREDENTIALS');
    }
    await this.db.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [
      user.id,
    ]);
    const stage =
      user.kind === 'external'
        ? 'full'
        : user.totp_enrolled_at === null
          ? 'totp_enrol'
          : 'totp_verify';
    const session = await this.sessions.create(user.id, stage);
    await this.audit.record({
      actorId: user.id,
      action: stage === 'full' ? 'auth.login' : 'auth.password_ok',
    });
    return { stage, ...session };
  }

  private async registerFailure(user: UserRow): Promise<void> {
    const failures = user.failed_logins + 1;
    const lock = failures >= MAX_FAILURES ? new Date(Date.now() + LOCK_MS) : null;
    await this.db.query('UPDATE users SET failed_logins = $2, locked_until = $3 WHERE id = $1', [
      user.id,
      lock === null ? failures : 0,
      lock,
    ]);
    await this.audit.record({
      actorId: user.id,
      action: lock === null ? 'auth.login_failed' : 'auth.account_locked',
    });
  }

  /** Démarre l'enrôlement TOTP : génère (ou reprend) le secret, qui n'est actif qu'une fois confirmé. */
  async startEnrol(ctx: AuthContext): Promise<{ secret: string; otpauthUri: string }> {
    if (ctx.stage !== 'totp_enrol') throw forbidden('WRONG_STAGE');
    const { MASTER_KEY, APP_NAME } = loadEnv();
    const row = await this.db.one<{ totp_secret_enc: string | null }>(
      'SELECT totp_secret_enc FROM users WHERE id = $1',
      [ctx.userId],
    );
    let secret: string;
    if (row?.totp_secret_enc) {
      secret = decryptSecret(row.totp_secret_enc, MASTER_KEY);
    } else {
      secret = generateTotpSecret();
      await this.db.query('UPDATE users SET totp_secret_enc = $2 WHERE id = $1', [
        ctx.userId,
        encryptSecret(secret, MASTER_KEY),
      ]);
    }
    return { secret, otpauthUri: otpauthUri(secret, ctx.email, APP_NAME) };
  }

  async confirmEnrol(ctx: AuthContext, code: string): Promise<LoginResult> {
    if (ctx.stage !== 'totp_enrol') throw forbidden('WRONG_STAGE');
    const secret = await this.secretOf(ctx.userId);
    if (secret === null || !verifyTotp(secret, code, Date.now())) {
      await this.audit.record({ actorId: ctx.userId, action: 'auth.totp_failed' });
      throw unauthorized('INVALID_CODE');
    }
    await this.db.query('UPDATE users SET totp_enrolled_at = now() WHERE id = $1', [ctx.userId]);
    await this.audit.record({ actorId: ctx.userId, action: 'auth.totp_enrolled' });
    return this.promote(ctx);
  }

  async verifyCode(ctx: AuthContext, code: string): Promise<LoginResult> {
    if (ctx.stage !== 'totp_verify') throw forbidden('WRONG_STAGE');
    const secret = await this.secretOf(ctx.userId);
    if (secret === null || !verifyTotp(secret, code, Date.now())) {
      const user = await this.db.one<UserRow>('SELECT * FROM users WHERE id = $1', [ctx.userId]);
      if (user !== undefined) await this.registerFailure(user);
      await this.sessions.destroy(ctx.sessionHash);
      throw unauthorized('INVALID_CODE');
    }
    await this.audit.record({ actorId: ctx.userId, action: 'auth.login' });
    return this.promote(ctx);
  }

  /** Nouvelle session complète à chaque changement de niveau (pas de fixation de session). */
  private async promote(ctx: AuthContext): Promise<LoginResult> {
    await this.sessions.destroy(ctx.sessionHash);
    const session = await this.sessions.create(ctx.userId, 'full');
    return { stage: 'full', ...session };
  }

  private async secretOf(userId: string): Promise<string | null> {
    const row = await this.db.one<{ totp_secret_enc: string | null }>(
      'SELECT totp_secret_enc FROM users WHERE id = $1',
      [userId],
    );
    return row?.totp_secret_enc ? decryptSecret(row.totp_secret_enc, loadEnv().MASTER_KEY) : null;
  }

  async logout(ctx: AuthContext): Promise<void> {
    await this.sessions.destroy(ctx.sessionHash);
    await this.audit.record({ actorId: ctx.userId, action: 'auth.logout' });
  }

  async changePassword(ctx: AuthContext, current: string, next: string): Promise<void> {
    const user = await this.db.one<UserRow>('SELECT * FROM users WHERE id = $1', [ctx.userId]);
    if (user === undefined || !(await verifyPassword(user.password_hash, current))) {
      throw unauthorized('INVALID_CREDENTIALS');
    }
    const problem = checkPasswordPolicy(next);
    if (problem !== null)
      throw badRequest(problem === 'too_short' ? 'PASSWORD_TOO_SHORT' : 'PASSWORD_COMPROMISED');
    await this.db.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [
      ctx.userId,
      await hashPassword(next),
    ]);
    await this.sessions.destroyAllOf(ctx.userId, ctx.sessionHash);
    await this.audit.record({ actorId: ctx.userId, action: 'auth.password_changed' });
  }

  async profile(ctx: AuthContext) {
    return {
      id: ctx.userId,
      email: ctx.email,
      displayName: ctx.displayName,
      kind: ctx.kind,
      roles: ctx.roles,
      stage: ctx.stage,
      csrfToken: ctx.csrfToken,
    };
  }
}
