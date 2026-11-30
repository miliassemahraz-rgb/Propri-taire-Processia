import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';

/**
 * Acceptation de l'incrément 1 (WP-26) : un seul scénario, `acceptance/increment-1.spec.ts`, contre
 * la même pile que les E2E (API et collab sur `processia_test`, web en `next start`, worker de
 * `global-setup.ts`). Le budget de 15 minutes du CDC est imposé par `globalTimeout` ; l'exécution
 * réelle (`pnpm acceptance:live`) le relâche, car les appels du fournisseur réel sont plus lents.
 */
const live = process.env['ACCEPTANCE_LIVE'] === '1';

export default defineConfig({
  ...base,
  testDir: './acceptance',
  retries: 0,
  globalTimeout: live ? 60 * 60_000 : 15 * 60_000,
  reporter: [['list']],
});
