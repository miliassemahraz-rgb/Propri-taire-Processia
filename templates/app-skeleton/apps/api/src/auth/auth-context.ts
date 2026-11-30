import type { Request } from 'express';

export type SessionStage = 'totp_enrol' | 'totp_verify' | 'full';

/** Utilisateur authentifié, posé sur la requête par `PolicyGuard`. */
export interface AuthContext {
  userId: string;
  email: string;
  displayName: string;
  kind: 'internal' | 'external';
  /** Rôles effectifs : rôles propres et rôles reçus par délégation en cours. */
  roles: string[];
  stage: SessionStage;
  sessionHash: string;
  csrfToken: string;
}

export type AuthedRequest = Request & { auth?: AuthContext };

export const SESSION_COOKIE = 'sid';

/** Extrait l'identité d'une requête déjà passée par `PolicyGuard`. */
export function authOf(request: AuthedRequest): AuthContext {
  if (request.auth === undefined) throw new Error('Route sans session : politique manquante.');
  return request.auth;
}
