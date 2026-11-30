/**
 * Politique de sécurité du contenu (CSP) des pages. Les scripts sont autorisés par **nonce** (un
 * jeton aléatoire par requête, posé par `proxy.ts`) : pas de `'unsafe-inline'` pour les scripts.
 * Les styles restent en `'unsafe-inline'` (attributs `style` de React) ; une injection de style
 * n'exécute pas de code.
 */
export interface CspOptions {
  nonce: string;
  /** `next dev` exige `eval` pour le rechargement à chaud. */
  development: boolean;
}

export function buildCsp(options: CspOptions): string {
  const scriptSrc = ["'self'", `'nonce-${options.nonce}'`, "'strict-dynamic'"];
  if (options.development) scriptSrc.push("'unsafe-eval'");
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': scriptSrc,
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}
