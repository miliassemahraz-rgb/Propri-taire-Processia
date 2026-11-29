import { describe, expect, it } from 'vitest';
import { buildCsp, originOf } from './csp';

describe('politique de sécurité du contenu', () => {
  const base = { nonce: 'abc123', development: false, collabUrl: 'wss://collab.exemple.fr/ws' };

  it('autorise les scripts par nonce, jamais en ligne', () => {
    const csp = buildCsp(base);
    expect(csp).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-eval/);
  });

  it('interdit les cadres, les objets et les bases externes', () => {
    const csp = buildCsp(base);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
  });

  it('limite les connexions à l’origine et au serveur de coédition', () => {
    expect(buildCsp(base)).toContain("connect-src 'self' wss://collab.exemple.fr");
    expect(buildCsp({ ...base, collabUrl: 'pas une url' })).toContain("connect-src 'self';");
  });

  it('n’autorise eval qu’en développement', () => {
    expect(buildCsp({ ...base, development: true })).toContain("'unsafe-eval'");
  });

  it('extrait l’origine d’une URL', () => {
    expect(originOf('ws://localhost:3002/chemin')).toBe('ws://localhost:3002');
    expect(originOf('x')).toBeNull();
  });
});
