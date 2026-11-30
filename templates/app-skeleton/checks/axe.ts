// Contrôle « accessibilité » : axe-core sur chaque écran ; toute violation `serious` ou `critical`
// fait échouer le test (RGAA, spécification 3.2). À appeler sur chaque page, dans chaque état.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

const BLOCKING = ['serious', 'critical'];

export async function expectNoBlockingA11yViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'])
    .analyze();
  const blocking = results.violations
    .filter((violation) => BLOCKING.includes(violation.impact ?? ''))
    .map(
      (violation) => `${violation.id} (${violation.impact}) : ${violation.nodes.length} élément(s)`,
    );
  expect(blocking, `Violations d'accessibilité sur « ${label} »`).toEqual([]);
}
