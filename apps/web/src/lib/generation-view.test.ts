import { describe, expect, it } from 'vitest';
import { findingText, findingWhere, keyedValue, reviewKey, stepLabels } from './generation-view';

describe('clé de la révision relue (différence ouverte, acquittement)', () => {
  it('change avec la génération et avec la révision relue', () => {
    const a = reviewKey({ id: 'g1', review: { revision: 'r1' } });
    expect(a).toBe(reviewKey({ id: 'g1', review: { revision: 'r1' } }));
    expect(a).not.toBe(reviewKey({ id: 'g1', review: { revision: 'r2' } }));
    expect(a).not.toBe(reviewKey({ id: 'g2', review: { revision: 'r1' } }));
    expect(reviewKey(null)).toBeNull();
  });

  it('une valeur posée pour une révision ne vaut plus pour la suivante', () => {
    const state = { key: reviewKey({ id: 'g1', review: { revision: 'r1' } }), value: true };
    expect(keyedValue(state, reviewKey({ id: 'g1', review: { revision: 'r1' } }), false)).toBe(
      true,
    );
    expect(keyedValue(state, reviewKey({ id: 'g1', review: { revision: 'r2' } }), false)).toBe(
      false,
    );
    expect(keyedValue(null, 'x', 'vide')).toBe('vide');
  });
});

describe('texte des constats des contrôles', () => {
  it('construit le texte depuis le code et les paramètres', () => {
    expect(
      findingText({
        code: 'DEPENDENCY_NOT_ALLOWED',
        params: { name: 'left-pad', version: '1.3.0' },
      }),
    ).toBe('La dépendance left-pad@1.3.0 n’est pas dans la liste blanche.');
    expect(findingText({ code: 'INCONNU', params: {} })).toContain('INCONNU');
  });

  it('indique le fichier et la ligne', () => {
    expect(findingWhere({ path: null, line: null })).toBeNull();
    expect(findingWhere({ path: 'a.ts', line: null })).toBe('a.ts');
    expect(findingWhere({ path: 'a.ts', line: 3 })).toBe('a.ts, ligne 3');
  });
});

describe('libellés des étapes de contrôle', () => {
  const label = (c: string): string => `cat:${c}`;
  it('utilise la catégorie, ou le script puis la commande sans catégorie', () => {
    expect(
      stepLabels(
        [
          { command: 'run', script: 'lint', category: 'lint' },
          { command: 'run', script: 'check:sast', category: null },
          { command: 'build', script: null, category: null },
        ],
        label,
      ),
    ).toEqual(['cat:lint', 'check:sast', 'build']);
  });
  it('distingue deux étapes de même catégorie par leur script', () => {
    expect(
      stepLabels(
        [
          { command: 'run', script: 'test', category: 'tests' },
          { command: 'run', script: 'test:int', category: 'tests' },
        ],
        label,
      ),
    ).toEqual(['cat:tests (test)', 'cat:tests (test:int)']);
  });
  it('numérote à défaut de nom distinct', () => {
    expect(
      stepLabels(
        [
          { command: 'test', script: null, category: 'tests' },
          { command: 'test', script: null, category: 'tests' },
        ],
        label,
      ),
    ).toEqual(['cat:tests (test) (1)', 'cat:tests (test) (2)']);
  });
});
