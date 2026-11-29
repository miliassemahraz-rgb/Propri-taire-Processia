/**
 * Politique de sécurité du contenu (CSP) des pages (WP-25, ADR 0032).
 *
 * Les scripts sont autorisés par **nonce** (un jeton aléatoire par requête, posé par `proxy.ts`) :
 * pas de `'unsafe-inline'` pour les scripts. Les styles restent en `'unsafe-inline'` : React Aria,
 * `bpmn-js` et les attributs `style` des composants en posent, et une injection de style n'exécute
 * pas de code. Les connexions sont limitées à l'origine du site (l'API passe par `/api`) et au
 * serveur de coédition.
 */
export interface CspOptions {
  nonce: string;
  /** `next dev` exige `eval` pour le rechargement à chaud. */
  development: boolean;
  /** URL WebSocket du serveur de coédition vue du navigateur (`COLLAB_PUBLIC_URL`). */
  collabUrl: string;
}

/** Origine d'une URL WebSocket, sans chemin ; `null` si l'URL est invalide. */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function buildCsp(options: CspOptions): string {
  const collab = originOf(options.collabUrl);
  const scriptSrc = ["'self'", `'nonce-${options.nonce}'`, "'strict-dynamic'"];
  if (options.development) scriptSrc.push("'unsafe-eval'");
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': scriptSrc,
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'", ...(collab === null ? [] : [collab])],
    'worker-src': ["'self'", 'blob:'],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(' ')}`)
    .join('; ');
}
