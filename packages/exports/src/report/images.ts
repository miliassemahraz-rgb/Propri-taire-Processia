/// <reference lib="dom" />
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { toBpmn } from '@processia/bpmn';
import type { BusinessModel } from '@processia/model';
import { Resvg } from '@resvg/resvg-js';
import { chromium } from 'playwright-core';
import type { ReportFigure } from './build.js';

/** Image PNG d'un diagramme, avec ses dimensions en pixels. */
export interface DiagramImage {
  png: Uint8Array;
  width: number;
  height: number;
}

export interface ImageOptions {
  /** Chromium à lancer (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`) ; absent : celui de Playwright. */
  executablePath?: string | undefined;
  /** Largeur maximale du PNG, en pixels (les diagrammes plus larges sont réduits). */
  maxWidth?: number;
  /** Police de repli quand celle du diagramme n'est pas installée. */
  fontFamily?: string;
}

const DEFAULT_MAX_WIDTH = 2400;
const DEFAULT_FONT = 'Liberation Sans';

const require = createRequire(import.meta.url);
const VIEWER = join(
  dirname(require.resolve('bpmn-js/package.json')),
  'dist/bpmn-viewer.production.min.js',
);

/**
 * SVG d'une liste de BPMN, par `bpmn-js` (`saveSVG`) dans un Chromium sans tête : le rendu est celui
 * de la visionneuse (spécification 6.4). Un seul navigateur et une seule page servent à tous les
 * diagrammes. Une importation qui échoue ou avertit lève une erreur : une image fausse ne doit pas
 * partir dans un rapport.
 */
export async function renderSvgs(
  items: readonly { id: string; xml: string }[],
  options: Pick<ImageOptions, 'executablePath'> = {},
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (items.length === 0) return out;
  const browser = await chromium.launch({
    ...(options.executablePath === undefined || options.executablePath === ''
      ? {}
      : { executablePath: options.executablePath }),
  });
  try {
    const context = await browser.newContext({
      locale: 'fr-FR',
      viewport: { width: 1600, height: 1000 },
    });
    const page = await context.newPage();
    await page.setContent(
      '<!doctype html><div id="canvas" style="width:1600px;height:1000px"></div>',
    );
    await page.addScriptTag({ path: VIEWER });
    for (const item of items) {
      const svg = await page.evaluate(async (xml) => {
        const w = window as unknown as {
          BpmnJS: new (o: unknown) => {
            importXML(x: string): Promise<{ warnings: { message: string }[] }>;
            saveSVG(): Promise<{ svg: string }>;
            destroy(): void;
          };
        };
        const viewer = new w.BpmnJS({ container: '#canvas' });
        try {
          const { warnings } = await viewer.importXML(xml);
          if (warnings.length > 0) {
            throw new Error(warnings.map((x) => x.message).join(' ; '));
          }
          return (await viewer.saveSVG()).svg;
        } finally {
          viewer.destroy();
        }
      }, item.xml);
      out.set(item.id, svg);
    }
    return out;
  } finally {
    await browser.close();
  }
}

/**
 * `bpmn-js` écrit ses pointes de flèche en `marker-end: url('#id')` : `resvg` ne les reconnaît que
 * sans guillemets. Sans ce nettoyage, les flux s'afficheraient sans flèche.
 */
export const unquoteUrls = (svg: string): string => svg.replace(/url\('(#[^']+)'\)/g, 'url($1)');

/** PNG d'un SVG (`@resvg/resvg-js`), fond blanc, largeur bornée. Pur : même SVG, mêmes octets. */
export function svgToPng(source: string, options: ImageOptions = {}): DiagramImage {
  const svg = unquoteUrls(source);
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const natural = new Resvg(svg, { font: { loadSystemFonts: true } });
  const fitTo =
    natural.width > maxWidth
      ? ({ mode: 'width', value: maxWidth } as const)
      : ({ mode: 'original' } as const);
  const resvg = new Resvg(svg, {
    background: '#ffffff',
    fitTo,
    font: {
      loadSystemFonts: true,
      defaultFontFamily: options.fontFamily ?? DEFAULT_FONT,
    },
  });
  const rendered = resvg.render();
  return { png: new Uint8Array(rendered.asPng()), width: rendered.width, height: rendered.height };
}

/**
 * Images des diagrammes d'un rapport : BPMN du modèle (`toBpmn`, disposition mémorisée comprise),
 * puis SVG par `bpmn-js` dans Chromium, puis PNG par `resvg`. Les clés sont les identifiants des
 * figures (`ReportFigure.id`).
 */
export async function renderFigureImages(
  model: BusinessModel,
  figures: readonly ReportFigure[],
  options: ImageOptions = {},
): Promise<Map<string, DiagramImage>> {
  const items: { id: string; xml: string }[] = [];
  for (const figure of figures) {
    items.push({ id: figure.id, xml: (await toBpmn(model, figure.diagram)).xml });
  }
  const svgs = await renderSvgs(items, options);
  const images = new Map<string, DiagramImage>();
  for (const [id, svg] of svgs) images.set(id, svgToPng(svg, options));
  return images;
}
