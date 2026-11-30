// Contrôle « scénarios » et « accessibilité » (spécification 3.2) : base commune des configurations
// Playwright. Chromium : PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH si un navigateur est déjà installé.
import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test';

export interface E2eOptions {
  testDir: string;
  baseURL: string;
  webServer?: PlaywrightTestConfig['webServer'];
}

export function e2eConfig(options: E2eOptions) {
  const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
  return defineConfig({
    testDir: options.testDir,
    // Les parcours partagent la base de test et ses comptes : un seul travailleur.
    fullyParallel: false,
    workers: 1,
    forbidOnly: !!process.env['CI'],
    retries: process.env['CI'] ? 1 : 0,
    timeout: 60_000,
    reporter: process.env['CI'] ? [['github'], ['html', { open: 'never' }]] : 'list',
    use: {
      baseURL: options.baseURL,
      locale: 'fr-FR',
      trace: 'off',
      ...devices['Desktop Chrome'],
      ...(executablePath ? { launchOptions: { executablePath } } : {}),
    },
    ...(options.webServer ? { webServer: options.webServer } : {}),
  });
}
