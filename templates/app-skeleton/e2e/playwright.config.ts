import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { e2eConfig } from '../checks/playwright.base';

// Configuration de développement (valeurs sans secret) : `.env` d'abord, puis `.env.example`, sans
// écraser les variables déjà posées (CI). Les serveurs lancés plus bas en héritent.
for (const name of ['.env', '.env.example']) {
  const file = fileURLToPath(new URL(`../${name}`, import.meta.url));
  if (existsSync(file)) process.loadEnvFile(file);
}

const baseURL = process.env['E2E_BASE_URL'] ?? 'http://localhost:53000';

// Les services d'infrastructure (PostgreSQL, MinIO, Mailpit) viennent de `pnpm services:up`.
// L'API remet la base à zéro (`db:reset`) avant de démarrer ; le worker attend que l'API soit prête.
export default e2eConfig({
  testDir: './tests',
  baseURL,
  webServer: process.env['E2E_BASE_URL']
    ? undefined
    : [
        {
          command: 'pnpm --filter @app/api db:reset && pnpm --filter @app/api start',
          cwd: '..',
          env: { NODE_ENV: 'development', AUTH_RATE_LIMIT_PER_MINUTE: '5000' },
          url: 'http://localhost:53001/health',
          reuseExistingServer: false,
          timeout: 90_000,
        },
        {
          command: 'pnpm --filter @app/api start:worker',
          cwd: '..',
          env: { NODE_ENV: 'development' },
          url: 'http://localhost:53002',
          reuseExistingServer: false,
          timeout: 90_000,
        },
        {
          command: 'pnpm --filter @app/web start',
          cwd: '..',
          url: `${baseURL}/connexion`,
          reuseExistingServer: !process.env['CI'],
          timeout: 90_000,
        },
      ],
});
