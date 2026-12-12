import { FINDING_CODES } from '@processia/checks';
import { messages } from '@processia/i18n';
import { describe, expect, it } from 'vitest';

describe('constats des contrôles de Processia', () => {
  it('chaque code de constat a son texte français (la page le construit, `checks` ne renvoie pas de texte affiché)', () => {
    const catalogue = messages.generation.finding as Record<string, string>;
    for (const code of FINDING_CODES) expect(catalogue[code], code).toBeTypeOf('string');
  });
});
