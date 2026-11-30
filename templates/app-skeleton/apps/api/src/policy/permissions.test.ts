import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  ALL_CASES_ROLES,
  allows,
  NON_DELEGABLE_ROLES,
  ROLE_KEYS,
  ROLE_PERMISSIONS,
  seesAllCases,
} from './permissions.js';
import { readCookie } from './policy.guard.js';

describe('matrice des droits', () => {
  it('l’administrateur a toutes les actions', () => {
    expect([...ROLE_PERMISSIONS.admin].sort()).toEqual([...ACTIONS].sort());
  });

  it('le client externe n’administre rien et n’accède qu’aux dossiers et documents', () => {
    expect([...ROLE_PERMISSIONS.client].sort()).toEqual([
      'case.read',
      'document.read',
      'document.upload',
    ]);
    for (const action of [
      'user.read',
      'user.manage',
      'audit.read',
      'case.assign',
      'registry.read',
    ] as const) {
      expect(allows(['client'], action)).toBe(false);
    }
  });

  it('un rôle inconnu n’accorde rien ; les rôles se cumulent', () => {
    expect(allows(['inconnu'], 'case.read')).toBe(false);
    expect(allows(['collaborator', 'manager'], 'case.close')).toBe(true);
    expect(allows([], 'case.read')).toBe(false);
  });

  it('seuls admin et manager voient tous les dossiers ; admin et client ne se délèguent pas', () => {
    expect([...ALL_CASES_ROLES].sort()).toEqual(['admin', 'manager']);
    expect(seesAllCases(['collaborator'])).toBe(false);
    expect(seesAllCases(['collaborator', 'manager'])).toBe(true);
    expect([...NON_DELEGABLE_ROLES].sort()).toEqual(['admin', 'client']);
  });

  it('chaque rôle de la matrice existe', () => {
    expect([...ROLE_KEYS].sort()).toEqual(['admin', 'client', 'collaborator', 'manager']);
  });
});

describe('lecture du cookie de session', () => {
  it('extrait la valeur nommée', () => {
    expect(readCookie('a=1; sid=abc%20def; b=2', 'sid')).toBe('abc def');
    expect(readCookie('a=1', 'sid')).toBeUndefined();
    expect(readCookie(undefined, 'sid')).toBeUndefined();
  });
});
