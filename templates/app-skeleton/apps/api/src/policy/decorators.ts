import { SetMetadata } from '@nestjs/common';
import type { Action } from './permissions.js';

export const POLICY_KEY = 'app:policy';

export type RoutePolicy =
  | { kind: 'can'; action: Action }
  | { kind: 'public' }
  | { kind: 'session_only' }
  | { kind: 'authenticated' };

/** Route réservée aux rôles qui ont l'action (matrice des droits). */
export const Can = (action: Action) => SetMetadata(POLICY_KEY, { kind: 'can', action });

/** Route sans connexion (connexion, santé). */
export const Public = () => SetMetadata(POLICY_KEY, { kind: 'public' });

/** Étapes de connexion : session partielle (TOTP à vérifier ou à enrôler) acceptée. */
export const SessionOnly = () => SetMetadata(POLICY_KEY, { kind: 'session_only' });

/** Tout utilisateur connecté (session complète), sans droit particulier. */
export const Authenticated = () => SetMetadata(POLICY_KEY, { kind: 'authenticated' });
