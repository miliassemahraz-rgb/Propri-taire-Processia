import path from 'node:path';
import type { NextConfig } from 'next';

const apiUrl = process.env['API_URL'] ?? 'http://localhost:3001';

/** En-têtes de sécurité fixes (la CSP à nonce, propre à chaque requête, est posée par `src/proxy.ts`). */
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Image de production (WP-25) : `NEXT_OUTPUT=standalone` produit un serveur autonome tracé depuis
  // la racine du monorepo. Sans la variable, `next start` reste utilisable (développement, E2E).
  ...(process.env['NEXT_OUTPUT'] === 'standalone'
    ? { output: 'standalone' as const, outputFileTracingRoot: path.resolve(process.cwd(), '../..') }
    : {}),
  // L'API est servie sous le même domaine : cookie SameSite=Strict (spécification 1.1).
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiUrl}/:path*` }];
  },
  async headers() {
    const hsts =
      process.env['NODE_ENV'] === 'production'
        ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
        : [];
    return [{ source: '/:path*', headers: [...securityHeaders, ...hsts] }];
  },
};

export default nextConfig;
