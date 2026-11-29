/// <reference lib="dom" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { toBpmn } from '@processia/bpmn';
import { buildCompleteModel, listDiagrams } from '@processia/model';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Proxy automatisé de l'essai manuel dans Camunda Modeler (WP-24, critère 4). Camunda Modeler et
 * demo.bpmn.io reposent sur le `Modeler` de bpmn-js (pas seulement le visualiseur) : on y importe
 * chaque diagramme exporté, on le réexporte, et on contrôle qu'aucun avertissement n'apparaît et
 * que les formes et les identifiants de Processia survivent à l'aller-retour. La vérification
 * manuelle dans l'application de bureau reste décrite dans le RUNBOOK.
 * Chromium requis (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`). `WP24_MODELER_SHOT=<fichier.png>`
 * écrit une capture du diagramme de niveau 2 dans le modeleur.
 */
const require = createRequire(import.meta.url);
const DIST = join(dirname(require.resolve('bpmn-js/package.json')), 'dist');
const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];

let browser: Browser;
let page: Page;
const pageErrors: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch(executablePath ? { executablePath } : {});
  page = await browser.newPage({ viewport: { width: 1500, height: 800 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') pageErrors.push(m.text());
  });
  await page.setContent('<div id="canvas" style="width:1500px;height:800px"></div>');
  for (const css of ['assets/diagram-js.css', 'assets/bpmn-js.css']) {
    await page.addStyleTag({ content: readFileSync(join(DIST, css), 'utf8') });
  }
  await page.addScriptTag({ path: join(DIST, 'bpmn-modeler.production.min.js') });
});

afterAll(async () => {
  await browser?.close();
});

interface RoundTrip {
  warnings: string[];
  shapes: number;
  withElementId: number;
  exported: string;
  error?: string;
}

async function roundTrip(xml: string): Promise<RoundTrip> {
  return page.evaluate(async (source) => {
    const w = window as unknown as { BpmnJS: new (o: unknown) => any; modeler?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
    w.modeler?.destroy();
    document.getElementById('canvas')!.innerHTML = '';
    const modeler = new w.BpmnJS({ container: '#canvas' });
    w.modeler = modeler;
    try {
      const { warnings } = await modeler.importXML(source);
      const all = modeler.get('elementRegistry').getAll();
      const { xml: exported } = await modeler.saveXML({ format: true });
      return {
        warnings: (warnings as { message: string }[]).map((x) => x.message),
        shapes: all.length,
        withElementId: all.filter(
          (e: { di?: { $attrs?: Record<string, string> } }) =>
            e.di?.$attrs?.['processia:elementId'] !== undefined,
        ).length,
        exported: exported as string,
      };
    } catch (e) {
      return { warnings: [], shapes: 0, withElementId: 0, exported: '', error: String(e) };
    }
  }, xml);
}

describe('Modeler de bpmn-js (moteur de Camunda Modeler et de demo.bpmn.io)', () => {
  it('importe et réexporte chaque diagramme sans avertissement ; les identifiants survivent', async () => {
    const model = buildCompleteModel();
    for (const diagram of listDiagrams(model)) {
      const { xml } = await toBpmn(model, diagram);
      const result = await roundTrip(xml);
      expect(result.error, diagram).toBeUndefined();
      expect(result.warnings, diagram).toEqual([]);
      expect(result.shapes, diagram).toBeGreaterThan(1);
      expect(result.withElementId, diagram).toBeGreaterThan(0);
      expect(result.exported, diagram).toContain('processia:elementId');
    }
    expect(pageErrors).toEqual([]);
  });

  it('capture du niveau 2 dans le modeleur', async () => {
    const out = process.env['WP24_MODELER_SHOT'];
    const model = buildCompleteModel();
    const diagram = listDiagrams(model).find((d) => d.startsWith('L2')) as string;
    const { xml } = await toBpmn(model, diagram);
    const result = await roundTrip(xml);
    expect(result.warnings).toEqual([]);
    if (out) {
      await page.evaluate(() => {
        const w = window as unknown as { modeler: { get(n: string): { zoom(a: string): void } } };
        w.modeler.get('canvas').zoom('fit-viewport');
      });
      await page.screenshot({ path: out });
    }
  });
});
