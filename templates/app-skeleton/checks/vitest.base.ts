// Contrôle « tests unitaires » (spécification 3.2) : Vitest. Les tests d'intégration (`*.int.test.ts`)
// exigent les services de `compose.yaml`.
import { defineConfig } from 'vitest/config';

export function unitConfig() {
  return defineConfig({
    test: {
      include: ['apps/*/src/**/*.test.{ts,tsx}', 'checks/**/*.test.{ts,mjs}'],
      exclude: ['**/node_modules/**', '**/dist/**', '**/*.int.test.ts'],
      environment: 'node',
      // Une suite qui ne contient aucun test est une erreur, pas un succès.
      passWithNoTests: false,
      testTimeout: 30_000,
    },
  });
}

export function integrationConfig() {
  return defineConfig({
    test: {
      include: ['apps/*/src/**/*.int.test.ts'],
      exclude: ['**/node_modules/**', '**/dist/**'],
      environment: 'node',
      setupFiles: ['checks/int-setup.ts'],
      fileParallelism: false,
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  });
}
