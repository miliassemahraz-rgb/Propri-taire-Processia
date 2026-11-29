import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp } from './lib/csp';

/**
 * Pose la CSP à nonce sur chaque page (WP-25, ADR 0032). Next.js lit le nonce dans l'en-tête de la
 * requête et l'applique à ses propres scripts ; le layout racine est rendu dynamiquement pour que
 * le nonce change à chaque requête.
 */
export function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp({
    nonce,
    development: process.env['NODE_ENV'] !== 'production',
    collabUrl: process.env['COLLAB_PUBLIC_URL'] ?? 'ws://localhost:3002',
  });
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', csp);
  return response;
}

export const config = {
  // Pages seulement : ni l'API (`/api`, qui pose sa propre politique), ni les fichiers statiques.
  matcher: [
    {
      source: '/((?!api/|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
