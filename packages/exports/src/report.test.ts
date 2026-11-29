import { messages } from '@processia/i18n';
import {
  buildCompleteModel,
  buildFinding,
  buildOptimisation,
  buildStatus,
  type Activity,
  type BusinessModel,
  type Element,
} from '@processia/model';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { describe, expect, it } from 'vitest';
import {
  buildReport,
  figureId,
  renderDocx,
  renderDossierHtml,
  renderXlsx,
  svgToPng,
  unquoteUrls,
  type DiagramImage,
  type ReportInput,
} from './index.js';

const PRODUCED_AT = '2026-11-29T10:00:00.000Z';
const SECRET = 'HYPOTHESE-INTERDITE';
const MISSION = { name: 'Mission pilote', clientName: 'Cabinet Exemple' };

function withElements(model: BusinessModel, elements: Element[]): BusinessModel {
  return {
    ...model,
    version: model.version + 1,
    elements: { ...model.elements, ...Object.fromEntries(elements.map((e) => [e.id, e])) },
  };
}

/** AS-IS : le modèle complet (un macroprocessus, un processus, un enchaînement). */
const asIs = buildCompleteModel();
const task = Object.values(asIs.elements).find(
  (e): e is Activity => e.kind === 'activity' && e.level === 'task',
) as Activity;

const finding = buildFinding({
  label: 'Ressaisie des pièces',
  family: 'waste',
  type: 'rekeying',
  severity: 3,
  location: [task.id],
  evidence: 'Les pièces sont saisies deux fois.',
  status: buildStatus({ value: 'confirmed' }),
});
const optA = buildOptimisation({
  label: 'Importer les pièces automatiquement',
  findingIds: [finding.id],
  touchedElementIds: [task.id],
  automationType: 'documents',
  status: buildStatus({ value: 'validated' }),
  gain: {
    timeHoursPerYear: { low: 120, high: 300, unit: 'h/an' },
    costEurPerYear: { low: 6000, high: 15000, unit: '€/an' },
    assumptions: [
      { label: 'Volume annuel', value: 1200, unit: 'occurrences/an', origin: 'model_indicator' },
      {
        label: 'Coût horaire chargé',
        value: 50,
        unit: '€/h',
        origin: 'standard_ratio',
        ref: 'Ratio de référence',
      },
    ],
    formula: 'volume × durée × coût horaire',
    score: 4,
  },
  effort: { score: 2, justification: 'Configuration seule', drivers: ['engine_configuration'] },
  decision: {
    value: 'accepted',
    cause: 'direct',
    submissionId: 's1',
    comment: 'Très utile',
    at: PRODUCED_AT,
    by: 'user-1',
  },
});
const optB = buildOptimisation({
  label: 'Agent IA de relance',
  findingIds: [finding.id],
  dependsOn: [optA.id],
  automationType: 'ai_agent',
  status: buildStatus({ value: 'confirmed' }),
  gain: {
    timeHoursPerYear: { low: 40, high: 80, unit: 'h/an' },
    assumptions: [],
    formula: 'part × durée',
    score: 2,
  },
  effort: { score: 5, justification: 'Intégration lourde', drivers: ['integration'] },
  decision: {
    value: 'rejected',
    cause: 'cascade',
    cascadeFrom: optA.id,
    submissionId: 's1',
    at: PRODUCED_AT,
    by: 'user-1',
  },
});
const hypothesisOpt = buildOptimisation({
  label: SECRET,
  findingIds: [finding.id],
  status: buildStatus({ value: 'hypothesis' }),
});
const toBe = withElements(asIs, [finding, optA, optB, hypothesisOpt]);

const input: ReportInput = {
  asIs,
  toBe,
  toBeClosed: true,
  sources: [],
  mission: MISSION,
  producedAt: PRODUCED_AT,
};

const PART_TITLES = Object.values(messages.exports.report.part);

describe('rapport de mission : construction', () => {
  const report = buildReport(input);

  it('contient les 5 parties dans l’ordre, puis l’annexe', () => {
    expect(report.document.deliverables.map((s) => s.title)).toEqual(PART_TITLES.slice(0, 5));
    expect(report.document.annex.title).toBe(messages.exports.report.part.annex);
  });

  it('prévoit un diagramme par niveau 0, 1 et 2 de l’AS-IS', () => {
    const diagrams = report.figures.map((f) => f.diagram);
    expect(diagrams[0]).toBe('L0');
    expect(diagrams.some((d) => d.startsWith('L1:'))).toBe(true);
    expect(diagrams.some((d) => d.startsWith('L2:'))).toBe(true);
    expect(diagrams.some((d) => d.startsWith('L3:'))).toBe(false);
    expect(report.figures.map((f) => f.id)).toEqual(diagrams.map(figureId));
    const blocks = report.document.deliverables[1]?.blocks ?? [];
    const figures = blocks.filter((b) => b.type === 'figure');
    expect(figures).toHaveLength(diagrams.length);
    for (const figure of figures) {
      expect(figure.type === 'figure' && figure.alt.length).toBeGreaterThan(10);
    }
  });

  it('exclut toute hypothèse non décidée', () => {
    const text = JSON.stringify(report);
    expect(text).not.toContain(SECRET);
    expect(report.counts).toMatchObject({
      findings: 1,
      optimisations: 2,
      accepted: 1,
      rejected: 1,
    });
  });

  it('liste les optimisations avec constat, gain, effort, dépendances et décision', () => {
    const table = report.sheets.find(
      (s) => s.sheet === messages.exports.report.sheet.optimisations,
    );
    expect(table).toBeDefined();
    const [a, b] = table?.rows ?? [];
    expect(a?.[1]).toBe(optA.label);
    expect(a?.[2]).toContain(finding.label);
    expect(a?.[4]).toBe('4');
    expect(a?.[12]).toBe(messages.exports.report.decision.accepted);
    expect(a?.[14]).toBe('Très utile');
    expect(b?.[7]).toContain(optA.code);
    expect(b?.[12]).toBe(messages.exports.report.decision.rejected);
    expect(b?.[13]).toContain(optA.code);
  });

  it('place les optimisations sur la matrice et totalise les seules acceptées', () => {
    const grid = report.sheets.find((s) => s.id === 'matrix');
    const gainRow = grid?.rows.find((r) => r[0] === 'Gain 4');
    expect(gainRow?.[2]).toBe(optA.code); // effort 2
    const totals = report.sheets.find((s) => s.id === 'gainTotals');
    expect(totals?.rows).toContainEqual([messages.optimisations.card.hours, '120', '300', 'h/an']);
    expect(totals?.rows).toContainEqual([
      messages.optimisations.card.cost,
      '6000',
      '15000',
      '€/an',
    ]);
  });

  it('sans décision connue, une optimisation est « à décider » ; les décisions fournies servent', () => {
    const open = buildReport({
      ...input,
      toBe: withElements(asIs, [finding, { ...optA, decision: undefined }]),
      toBeClosed: false,
      decisions: new Map([[optA.id, { value: 'rejected', cause: 'direct', comment: 'Trop cher' }]]),
    });
    const decisions = open.sheets.find((s) => s.id === 'decisions');
    expect(decisions?.rows[0]?.[2]).toBe(messages.exports.report.decision.rejected);
    expect(open.document.notices).toContain(messages.exports.report.notice.toBeOpen);
    expect(open.counts.accepted).toBe(0);
  });

  it('est déterministe', () => {
    expect(JSON.stringify(buildReport(input))).toBe(JSON.stringify(report));
  });
});

/** PNG réel (resvg) : un petit rectangle. */
function fakeImage(): DiagramImage {
  return svgToPng(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120"><rect width="300" height="120" fill="#d0e0ff" stroke="#003"/><text x="10" y="60" font-size="20">Test</text></svg>',
  );
}

describe('images des diagrammes', () => {
  it('les pointes de flèche de bpmn-js sont lisibles par resvg (guillemets retirés)', () => {
    const svg = `<path style="stroke: #000; marker-end: url('#m1');" d="M0,0L9,9"/>`;
    expect(unquoteUrls(svg)).toBe(
      `<path style="stroke: #000; marker-end: url(#m1);" d="M0,0L9,9"/>`,
    );
  });

  it('une flèche change l’image : le marqueur est dessiné', () => {
    const body = (marker: string): string =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><defs><marker id="m" viewBox="0 0 20 20" refX="11" refY="10" markerWidth="10" markerHeight="10" orient="auto"><path d="M 1 5 L 11 10 L 1 15 Z" fill="#000"/></marker></defs><path d="M5,20L50,20" stroke="#000" stroke-width="2" ${marker}/></svg>`;
    const withArrow = svgToPng(body(`style="marker-end: url('#m');"`));
    const without = svgToPng(body(''));
    expect(Buffer.from(withArrow.png).equals(Buffer.from(without.png))).toBe(false);
  });
});

describe('rapport de mission : restitution', () => {
  const report = buildReport(input);
  const images = new Map(report.figures.map((f) => [f.id, fakeImage()] as const));

  it('Word : 5 parties, un titre par diagramme et les images (critère 1)', async () => {
    const bytes = await renderDocx(report.document, PRODUCED_AT, { images });
    const html = (await mammoth.convertToHtml({ buffer: Buffer.from(bytes) })).value;
    const headings = [...html.matchAll(/<h([123])>(.*?)<\/h\1>/g)].map((m) => ({
      level: Number(m[1]),
      text: (m[2] ?? '').replace(/<[^>]+>/g, ''),
    }));
    const level1 = headings.filter((h) => h.level === 1).map((h) => h.text);
    for (const title of PART_TITLES) expect(level1).toContain(title);
    for (const level of ['L0', 'L1', 'L2'] as const) {
      const prefix =
        level === 'L0' ? messages.exports.report.figure.L0 : `Niveau ${level.slice(1)} :`;
      expect(
        headings.some((h) => h.level === 3 && h.text.startsWith(prefix)),
        level,
      ).toBe(true);
    }
    const zip = await JSZip.loadAsync(bytes);
    const media = Object.keys(zip.files).filter((n) => n.startsWith('word/media/'));
    expect(media.length).toBeGreaterThanOrEqual(1);
    const documentXml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    expect(documentXml.match(/<w:drawing>/g)?.length).toBe(report.figures.length);
    expect(documentXml).toContain('descr="Diagramme BPMN');
    expect(documentXml).not.toContain(SECRET);
  });

  it('Word : même contenu, mêmes octets (déterminisme)', async () => {
    const a = await renderDocx(report.document, PRODUCED_AT, { images });
    const b = await renderDocx(report.document, PRODUCED_AT, { images });
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('Word : sans image, le titre du diagramme reste et un texte l’explique', async () => {
    const bytes = await renderDocx(report.document, PRODUCED_AT);
    const text = (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
    expect(text).toContain(messages.exports.report.figure.missing);
  });

  it('HTML du PDF : titres h2 par partie, images avec alternative, tableaux à en-têtes', () => {
    const html = renderDossierHtml(report.document, { images });
    for (const title of PART_TITLES) expect(html).toContain(title);
    expect(html).toContain('<img src="data:image/png;base64,');
    expect(html).toMatch(/<img [^>]*alt="Diagramme BPMN/);
    expect(html).not.toContain(SECRET);
  });

  it('Excel : une feuille « Optimisations » avec des notes numériques, et les feuilles du dossier', async () => {
    const bytes = await renderXlsx(report.document, PRODUCED_AT, { tables: report.sheets });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(bytes) as unknown as ArrayBuffer);
    const names = workbook.worksheets.map((w) => w.name);
    for (const expected of [
      messages.exports.sheet.raci,
      messages.exports.sheet.rules,
      messages.exports.report.sheet.findings,
      messages.exports.report.sheet.optimisations,
      messages.exports.report.sheet.decisions,
      messages.exports.report.sheet.matrix,
      messages.exports.report.sheet.gains,
      messages.exports.report.sheet.assumptions,
    ]) {
      expect(names).toContain(expected);
    }
    const sheet = workbook.getWorksheet(messages.exports.report.sheet.optimisations);
    expect(sheet?.getRow(1).getCell(2).value).toBe(messages.exports.report.col.optimisation);
    expect(sheet?.getRow(2).getCell(2).value).toBe(optA.label);
    expect(sheet?.getRow(2).getCell(5).value).toBe(4);
    const gains = workbook.getWorksheet(messages.exports.report.sheet.gains);
    expect(gains?.getRow(2).getCell(5).value).toBe(120);
    expect(JSON.stringify(names)).not.toContain(SECRET);
    const all = workbook.worksheets.flatMap((w) => {
      const values: unknown[] = [];
      w.eachRow((row) => row.eachCell((cell) => values.push(cell.value)));
      return values;
    });
    expect(JSON.stringify(all)).not.toContain(SECRET);
  });
});
