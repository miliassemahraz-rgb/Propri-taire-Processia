import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { testDbEnv } from './test-env.js';

const baseURL = process.env['E2E_BASE_URL'] ?? 'http://localhost:3000';
// En CI, Chromium est installé par `playwright install`. Sur un poste où il est déjà présent,
// PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH permet de le réutiliser.
const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
const root = fileURLToPath(new URL('..', import.meta.url));

// Clé de signature des paquets (WP-38, WP-39) : paire jetable, créée pour l'exécution et jamais écrite
// sur disque ni versionnée. L'API et le worker la reçoivent par l'environnement du processus.
if (!process.env['APP_PACKAGE_SIGNING_KEY']) {
  process.env['APP_PACKAGE_SIGNING_KEY'] = generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString()
    .trim()
    .replace(/\n/g, '\\n');
}

export default defineConfig({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  // Les parcours partagent la base de test et ses comptes : un seul travailleur.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    locale: 'fr-FR',
    trace: 'off',
    ...devices['Desktop Chrome'],
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  webServer: process.env['E2E_BASE_URL']
    ? undefined
    : [
        {
          // Base de test remise à l'état du seed, puis API sur cette base.
          command:
            'pnpm --filter @processia/db e2e:prepare && node --env-file=.env.example --env-file-if-exists=.env apps/api/dist/main.js',
          cwd: root,
          // Limite d'appels de `/auth/*` élevée pour les parcours (jamais en production : `loadEnv`
          // la refuse) : sans elle, les connexions en série attendent la fin de la fenêtre de 60 s.
          env: {
            ...testDbEnv,
            NODE_ENV: 'development',
            AUTH_RATE_LIMIT_PER_MINUTE: '3000',
            // Contrôles simulés (WP-33) : le runner Docker n'est pas lancé par les parcours.
            APPGEN_CHECKS: 'simulated',
          },
          url: 'http://localhost:3001/health',
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          // Serveur de coédition (WP-10) sur la même base de test.
          command:
            'node --env-file=.env.example --env-file-if-exists=.env apps/collab/dist/main.js',
          cwd: root,
          env: { ...testDbEnv, NODE_ENV: 'development' },
          url: 'http://localhost:3002',
          reuseExistingServer: false,
          timeout: 60_000,
        },
        {
          command: 'pnpm --filter @processia/web start',
          cwd: root,
          url: baseURL,
          reuseExistingServer: !process.env['CI'],
          timeout: 60_000,
        },
      ],
});
