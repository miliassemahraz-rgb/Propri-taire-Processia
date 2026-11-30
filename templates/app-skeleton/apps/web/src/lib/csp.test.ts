import { describe, expect, it } from 'vitest';
import { buildCsp } from './csp';

describe('CSP à nonce', () => {
  it('autorise les scripts par nonce seulement, jamais en ligne', () => {
    const csp = buildCsp({ nonce: 'abc', development: false });
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it('autorise eval en développement seulement', () => {
    expect(buildCsp({ nonce: 'abc', development: true })).toContain("'unsafe-eval'");
  });
});
