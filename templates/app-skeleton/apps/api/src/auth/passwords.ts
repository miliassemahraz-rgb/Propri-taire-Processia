import { hash, verify } from '@node-rs/argon2';

export const PASSWORD_MIN_LENGTH = 12;

/** Mots de passe courants refusés (liste volontairement courte, comparaison en minuscules). */
const COMPROMISED = new Set([
  'password1234',
  'password12345',
  'motdepasse123',
  'motdepasse1234',
  'azerty123456',
  'qwerty123456',
  'azertyazerty',
  'azertyuiop12',
  'administrateur',
  'admin1234567',
  'changeme1234',
  'bienvenue1234',
  '123456789012',
]);

export type PasswordProblem = 'too_short' | 'compromised';

/** Vérifie la politique de mot de passe ; renvoie le problème, ou `null` si le mot de passe convient. */
export function checkPasswordPolicy(password: string): PasswordProblem | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'too_short';
  if (COMPROMISED.has(password.toLowerCase().replace(/\s+/g, ''))) return 'compromised';
  return null;
}

// argon2id (19 Mio, 2 passes), valeurs recommandées par l'OWASP.
const OPTIONS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}
