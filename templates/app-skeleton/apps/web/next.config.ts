import type { NextConfig } from 'next';

const apiUrl = process.env['API_URL'] ?? 'http://localhost:53001';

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
  // Image de production : `NEXT_OUTPUT=standalone` produit un serveur autonome.
  ...(process.env['NEXT_OUTPUT'] === 'standalone' ? { output: 'standalone' as const } : {}),
  // L'API est servie sous le même domaine (`/api`) : cookie de session SameSite, pas de CORS.
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiUrl}/:path*` }];
  },
  async headers() {
    const hsts =
      process.env['NODE_ENV'] === 'production' && process.env['COOKIE_SECURE'] !== 'false'
        ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
        : [];
    return [{ source: '/:path*', headers: [...securityHeaders, ...hsts] }];
  },
};

export default nextConfig;
