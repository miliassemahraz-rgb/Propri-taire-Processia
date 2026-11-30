import { NextResponse, type NextRequest } from 'next/server';
import { buildCsp } from './lib/csp';

/** Pose la CSP à nonce sur chaque page ; Next.js applique le nonce à ses propres scripts. */
export function proxy(request: NextRequest): NextResponse {
  const nonce = btoa(crypto.randomUUID());
  const csp = buildCsp({ nonce, development: process.env['NODE_ENV'] !== 'production' });
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', csp);
  return response;
}

export const config = {
  // Pages seulement : ni l'API (`/api`), ni les fichiers statiques.
  matcher: [
    {
      source: '/((?!api/|_next/static|_next/image|favicon.ico|logo.svg).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
