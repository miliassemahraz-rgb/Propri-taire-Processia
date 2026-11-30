/**
 * Matrice des droits : rôle -> actions. C'est l'unique endroit où l'on décide qui peut faire quoi ;
 * chaque route la consulte par `@Can(action)`.
 *
 * Portée des enregistrements : `admin` et `manager` voient tous les dossiers ; `collaborator` et
 * `client` ne voient que les dossiers qui leur sont affectés (`case_assignments`).
 */
export const ACTIONS = [
  'user.read',
  'user.manage',
  'case.read',
  'case.create',
  'case.close',
  'case.assign',
  'registry.read',
  'document.read',
  'document.upload',
  'audit.read',
  'retention.manage',
  'delegation.manage',
] as const;

export type Action = (typeof ACTIONS)[number];

export const ROLE_KEYS = ['admin', 'manager', 'collaborator', 'client'] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export const ROLE_PERMISSIONS: Record<RoleKey, readonly Action[]> = {
  admin: ACTIONS,
  manager: [
    'user.read',
    'case.read',
    'case.create',
    'case.close',
    'case.assign',
    'registry.read',
    'document.read',
    'document.upload',
    'audit.read',
    'delegation.manage',
  ],
  collaborator: [
    'case.read',
    'case.create',
    'document.read',
    'document.upload',
    'delegation.manage',
  ],
  client: ['case.read', 'document.read', 'document.upload'],
};

/** Rôles qui voient tous les dossiers sans affectation. */
export const ALL_CASES_ROLES: readonly RoleKey[] = ['admin', 'manager'];

/** Rôles qu'on ne peut jamais déléguer. */
export const NON_DELEGABLE_ROLES: readonly RoleKey[] = ['admin', 'client'];

export function isRoleKey(value: string): value is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(value);
}

/** Vrai si l'un des rôles accorde l'action. */
export function allows(roles: readonly string[], action: Action): boolean {
  return roles.some((role) => isRoleKey(role) && ROLE_PERMISSIONS[role].includes(action));
}

export function seesAllCases(roles: readonly string[]): boolean {
  return roles.some((role) => (ALL_CASES_ROLES as readonly string[]).includes(role));
}
