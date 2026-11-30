import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, randomToken, safeEqual, sha256Hex } from './crypto.js';
import { checkPasswordPolicy, hashPassword, verifyPassword } from './passwords.js';

describe('mots de passe', () => {
  it('applique la politique (longueur, mots de passe courants)', () => {
    expect(checkPasswordPolicy('court')).toBe('too_short');
    expect(checkPasswordPolicy('Motdepasse123')).toBe('compromised');
    expect(checkPasswordPolicy('Un-mot-de-passe-solide-2026')).toBeNull();
  });

  it('hache en argon2id et vérifie', async () => {
    const hash = await hashPassword('Un-mot-de-passe-solide-2026');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'Un-mot-de-passe-solide-2026')).toBe(true);
    expect(await verifyPassword(hash, 'autre')).toBe(false);
    expect(await verifyPassword('pas-un-hachage', 'x')).toBe(false);
  });
});

describe('crypto', () => {
  const key = 'une-cle-maitre-de-test-de-32-caracteres-minimum';

  it('chiffre et déchiffre un secret ; une autre clé échoue', () => {
    const encrypted = encryptSecret('JBSWY3DPEHPK3PXP', key);
    expect(encrypted).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(encrypted, key)).toBe('JBSWY3DPEHPK3PXP');
    expect(() => decryptSecret(encrypted, 'autre-cle-de-test-de-32-caracteres-xxxxxx')).toThrow();
    expect(() => decryptSecret('v2.a.b.c', key)).toThrow();
  });

  it('produit des jetons uniques et compare sans fuite de longueur', () => {
    expect(randomToken()).not.toBe(randomToken());
    expect(randomToken().length).toBeGreaterThanOrEqual(43);
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(sha256Hex('a')).toHaveLength(64);
  });
});
