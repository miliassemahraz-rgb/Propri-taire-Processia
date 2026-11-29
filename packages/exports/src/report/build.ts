import type { DocBlock, DocSection, DocTable, DossierDocument } from '@processia/contracts';
import { t, type MessageKey } from '@processia/i18n';
import {
  buildMatrix,
  buildOutline,
  deliverableView,
  isQuickWin,
  liveOptimisations,
  listDiagrams,
  type Activity,
  type BusinessModel,
  type DiagramId,
  type Finding,
  type Optimisation,
  type Range,
} from '@processia/model';
import { buildDossier, type DossierSource } from '../dossier/build.js';

/** Décision du validateur sur une optimisation, telle que le rapport la présente. */
export interface ReportDecision {
  value: 'accepted' | 'rejected';
  cause: 'direct' | 'cascade';
  /** Identifiant de l'optimisation dont le refus a entraîné celui-ci (cause `cascade`). */
  cascadeFrom?: string | undefined;
  comment?: string | undefined;
  at?: string | undefined;
}

export interface ReportInput {
  /** Modèle de la version validée de l'AS-IS (sans filtrage : la vue des livrables est appliquée ici). */
  asIs: BusinessModel;
  /** Modèle d'où viennent le diagnostic et le TO-BE : la recomposition de la clôture, ou la tête. */
  toBe: BusinessModel;
  /** La validation du TO-BE est close : `toBe` est le TO-BE recomposé. */
  toBeClosed: boolean;
  /**
   * Décisions en vigueur par identifiant d'optimisation, quand le modèle ne les porte pas encore
   * (validation non close). Celle du modèle (`Optimisation.decision`) l'emporte.
   */
  decisions?: ReadonlyMap<string, ReportDecision> | undefined;
  sources: DossierSource[];
  mission: { name: string; clientName: string };
  /** Date de la version la plus récente (ISO) : le document ne dépend d'aucune horloge. */
  producedAt: string;
}

/** Un diagramme du rapport : son image est produite à part (`@processia/exports`, `render/diagrams`). */
export interface ReportFigure {
  id: string;
  diagram: DiagramId;
}

export interface ReportResult {
  document: DossierDocument;
  /** Tous les tableaux du classeur Excel : ceux du dossier d'analyse, puis ceux du rapport. */
  sheets: DocTable[];
  figures: ReportFigure[];
  /** Compteurs repris par la page « Exports » et le rapport. */
  counts: { findings: number; optimisations: number; accepted: number; rejected: number };
}

const tk = (key: string, values?: Record<string, string | number>): string =>
  t(key as MessageKey, values);

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code.localeCompare(b.code, 'en', { numeric: true });

const MAX_ALT_STEPS = 12;

/** Modèle dont sont tirés les diagrammes de l'AS-IS : sans hypothèse (CDC 3.4). */
export const asIsDiagramModel = (asIs: BusinessModel): BusinessModel => deliverableView(asIs);

/** Le TO-BE de la clôture : tout le modèle recomposé, sans hypothèse. */
export const toBeDiagramModel = (toBe: BusinessModel): BusinessModel => deliverableView(toBe);

export const figureId = (diagram: DiagramId): string => `fig-${diagram.replace(':', '-')}`;

function table(
  id: string,
  options: {
    columns: string[];
    rows: string[][];
    rowHeader?: boolean;
    numericColumns?: number[];
  },
): DocTable {
  return {
    id,
    caption: tk(`exports.report.caption.${id}`),
    columns: options.columns,
    rows: options.rows,
    rowHeader: options.rowHeader ?? true,
    sheet: tk(`exports.report.sheet.${id}`),
    empty: tk(`exports.report.empty.${id}`),
    ...(options.numericColumns === undefined ? {} : { numericColumns: options.numericColumns }),
  };
}

const tableBlock = (value: DocTable): DocBlock => ({ type: 'table', table: value });

const num = (value: number | undefined): string => (value === undefined ? '' : String(value));

/** Libellé d'un élément : « code · libellé » ; vide si l'élément n'existe pas. */
function labelOf(model: BusinessModel, id: string): string {
  const element = model.elements[id];
  return element === undefined
    ? ''
    : t('exports.report.value.codeLine', { code: element.code, label: element.label });
}

const joinLabels = (model: BusinessModel, ids: readonly string[]): string =>
  ids
    .map((id) => labelOf(model, id))
    .filter((x) => x !== '')
    .join('\n');

// ---------------------------------------------------------------------------------------------
// Figures de l'AS-IS
// ---------------------------------------------------------------------------------------------

/** Diagrammes illustrés : niveaux 0, 1 et 2, dans l'ordre de lecture (macroprocessus puis ses processus). */
export function reportDiagrams(model: BusinessModel): DiagramId[] {
  const all = listDiagrams(model);
  const l1 = all.filter((d) => d.startsWith('L1:'));
  const l2 = all.filter((d) => d.startsWith('L2:'));
  const parentOf = (diagram: DiagramId): string | undefined => {
    const el = model.elements[diagram.slice(3)];
    return el?.kind === 'activity' ? el.parentId : undefined;
  };
  const ordered: DiagramId[] = all.includes('L0') ? ['L0'] : [];
  for (const macro of l1) {
    ordered.push(macro);
    ordered.push(...l2.filter((d) => parentOf(d) === macro.slice(3)));
  }
  // Processus rattachés à un macroprocessus absent (modèle incomplet) : en fin de liste.
  ordered.push(...l2.filter((d) => !ordered.includes(d)));
  return ordered;
}

function figureBlock(model: BusinessModel, diagram: DiagramId): DocBlock {
  const level = diagram.slice(0, 2) as 'L0' | 'L1' | 'L2';
  const anchor = level === 'L0' ? undefined : model.elements[diagram.slice(3)];
  const caption = tk(`exports.report.figure.${level}`, {
    code: anchor?.code ?? '',
    label: anchor?.label ?? '',
  });
  const outline = buildOutline(model, diagram);
  const steps = (outline?.nodes ?? [])
    .filter((n) => n.kind !== 'start' && n.kind !== 'end' && n.kind !== 'boundary')
    .map((n) => n.label);
  const shown = steps.slice(0, MAX_ALT_STEPS).join(', ');
  const more =
    steps.length > MAX_ALT_STEPS
      ? `, ${t('exports.report.figure.altMore', { count: steps.length - MAX_ALT_STEPS })}`
      : '';
  const alt =
    steps.length === 0
      ? t('exports.report.figure.altEmpty', { caption })
      : t('exports.report.figure.alt', { caption, steps: `${shown}${more}` });
  return { type: 'figure', id: figureId(diagram), diagram, caption, alt };
}

// ---------------------------------------------------------------------------------------------
// Construction du rapport
// ---------------------------------------------------------------------------------------------

function formatDate(iso: string): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(iso),
  );
}

/** Décision en vigueur d'une optimisation : celle du modèle (TO-BE recomposé), sinon celle fournie. */
function decisionOf(
  optimisation: Optimisation,
  fallback: ReadonlyMap<string, ReportDecision> | undefined,
): ReportDecision | undefined {
  const own = optimisation.decision;
  if (own !== undefined) {
    return {
      value: own.value,
      cause: own.cause,
      cascadeFrom: own.cascadeFrom,
      comment: own.comment,
      at: own.at,
    };
  }
  return fallback?.get(optimisation.id);
}

function sumRange(
  items: readonly Optimisation[],
  pick: (o: Optimisation) => Range | undefined,
): { low: number; high: number; unit: string } | null {
  let low = 0;
  let high = 0;
  let unit = '';
  let any = false;
  for (const o of items) {
    const r = pick(o);
    if (r === undefined) continue;
    any = true;
    low += r.low;
    high += r.high;
    unit = r.unit;
  }
  const round = (n: number): number => Math.round(n * 100) / 100;
  return any ? { low: round(low), high: round(high), unit } : null;
}

/**
 * Projette le modèle en rapport de mission (spécification 6.4, CDC 3.5) : analyse, AS-IS (avec ses
 * diagrammes L0 à L2), diagnostic, TO-BE (optimisations, décisions, matrice) et gains avec leurs
 * hypothèses de calcul. Fonction pure et déterministe : les images des diagrammes sont fournies à
 * part par le rendu, sous les identifiants des blocs `figure`. Aucune hypothèse non décidée
 * n'y figure (`deliverableView`, CDC 3.4).
 */
export function buildReport(input: ReportInput): ReportResult {
  const asIsView = asIsDiagramModel(input.asIs);
  const toBeView = toBeDiagramModel(input.toBe);
  const dossier = buildDossier({
    model: input.asIs,
    sources: input.sources,
    mission: input.mission,
    producedAt: input.producedAt,
  });

  // ------------------------------------------------------------------ 1. analyse
  const dossierSection = (id: string): DocBlock[] =>
    dossier.deliverables.find((s) => s.id === id)?.blocks ?? [];
  const analysisBlocks: DocBlock[] = [
    { type: 'paragraph', text: t('exports.report.intro.analysis') },
    ...dossierSection('business_sheet'),
    ...dossierSection('actors_raci'),
  ];

  // ------------------------------------------------------------------ 2. AS-IS
  const activities = Object.values(asIsView.elements).filter(
    (e): e is Activity => e.kind === 'activity',
  );
  const macros = activities.filter((a) => a.level === 'macro').sort(byCode);
  const childrenOf = (parentId: string): Activity[] =>
    activities.filter((a) => a.parentId === parentId);
  const asIsMap = table('asIsMap', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.macro'),
      t('exports.report.col.processes'),
      t('exports.report.col.tasks'),
      t('exports.report.col.steps'),
    ],
    rows: macros.map((macro) => {
      const processes = childrenOf(macro.id).filter((a) => a.level === 'process');
      const tasks = processes.flatMap((p) => childrenOf(p.id)).filter((a) => a.level === 'task');
      const steps = tasks.flatMap((x) => childrenOf(x.id)).filter((a) => a.level === 'step');
      return [
        macro.code,
        macro.label,
        String(processes.length),
        String(tasks.length),
        String(steps.length),
      ];
    }),
    rowHeader: false,
    numericColumns: [2, 3, 4],
  });
  const diagrams = reportDiagrams(asIsView);
  const asIsBlocks: DocBlock[] = [
    { type: 'paragraph', text: t('exports.report.intro.asIs') },
    tableBlock(asIsMap),
  ];
  if (diagrams.length === 0) {
    asIsBlocks.push({ type: 'note', text: t('exports.report.empty.figures') });
  }
  for (const diagram of diagrams) asIsBlocks.push(figureBlock(asIsView, diagram));

  // ------------------------------------------------------------------ 3. diagnostic
  const findings = Object.values(toBeView.elements)
    .filter((e): e is Finding => e.kind === 'finding')
    .sort(byCode);
  const familyOrder = ['waste', 'flow_and_delay', 'organisation', 'risk_compliance'];
  const findingsByFamily = table('findingsByFamily', {
    columns: [t('exports.report.col.family'), t('exports.report.col.count')],
    rows: familyOrder
      .map((family) => [
        tk(`exports.report.findingFamily.${family}`),
        String(findings.filter((f) => f.family === family).length),
      ])
      .filter((row) => row[1] !== '0'),
    numericColumns: [1],
  });
  const findingsTable = table('findings', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.family'),
      t('exports.col.type'),
      t('exports.col.label'),
      t('exports.report.col.severity'),
      t('exports.report.col.location'),
      t('exports.report.col.evidence'),
      t('exports.report.col.detection'),
      t('exports.col.status'),
    ],
    rows: findings.map((f) => [
      f.code,
      tk(`exports.report.findingFamily.${f.family}`),
      tk(`exports.report.findingType.${f.type}`),
      f.label,
      tk(`exports.report.severity.${f.severity}`),
      joinLabels(toBeView, f.location),
      f.evidence ?? '',
      tk(`exports.report.detection.${f.detection.by}`),
      tk(`exports.status.${f.status.value}`),
    ]),
  });
  const diagnosticBlocks: DocBlock[] = [
    { type: 'paragraph', text: t('exports.report.intro.diagnostic') },
    tableBlock(findingsByFamily),
    tableBlock(findingsTable),
  ];

  // ------------------------------------------------------------------ 4. TO-BE
  const optimisations = liveOptimisations(toBeView);
  const decisionByOpt = new Map(
    optimisations.map((o) => [o.id, decisionOf(o, input.decisions)] as const),
  );
  const decisionLabel = (d: ReportDecision | undefined): string =>
    tk(`exports.report.decision.${d?.value ?? 'undecided'}`);
  const causeLabel = (d: ReportDecision | undefined): string => {
    if (d === undefined) return '';
    if (d.cause === 'cascade') {
      const from = d.cascadeFrom === undefined ? undefined : toBeView.elements[d.cascadeFrom];
      return t('exports.report.decision.cause.cascade', { code: from?.code ?? '' });
    }
    return t('exports.report.decision.cause.direct');
  };
  const optimisationsTable = table('optimisations', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.optimisation'),
      t('exports.report.col.findingsTreated'),
      t('exports.report.col.automation'),
      t('exports.report.col.gainScore'),
      t('exports.report.col.effortScore'),
      t('exports.report.col.quickWin'),
      t('exports.col.dependsOn'),
      t('exports.report.col.alternativeOf'),
      t('exports.report.col.touched'),
      t('exports.report.col.drivers'),
      t('exports.report.col.effortWhy'),
      t('exports.report.col.decision'),
      t('exports.report.col.cause'),
      t('exports.report.col.comment'),
    ],
    rows: optimisations.map((o) => {
      const decision = decisionByOpt.get(o.id);
      return [
        o.code,
        o.label,
        joinLabels(toBeView, o.findingIds),
        o.automationType === undefined ? '' : tk(`exports.report.automation.${o.automationType}`),
        String(o.gain.score),
        String(o.effort.score),
        t(isQuickWin(o.gain.score, o.effort.score) ? 'exports.value.yes' : 'exports.value.no'),
        joinLabels(toBeView, o.dependsOn),
        o.alternativeOf === undefined ? '' : labelOf(toBeView, o.alternativeOf),
        joinLabels(toBeView, o.touchedElementIds),
        o.effort.drivers.map((d) => tk(`exports.report.driver.${d}`)).join(', '),
        o.effort.justification,
        decisionLabel(decision),
        causeLabel(decision),
        decision?.comment ?? '',
      ];
    }),
    numericColumns: [4, 5],
  });
  const decided = optimisations.filter((o) => decisionByOpt.get(o.id) !== undefined);
  const decisionsTable = table('decisions', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.optimisation'),
      t('exports.report.col.decision'),
      t('exports.report.col.cause'),
      t('exports.report.col.comment'),
      t('exports.report.col.decidedAt'),
    ],
    rows: decided.map((o) => {
      const d = decisionByOpt.get(o.id);
      return [
        o.code,
        o.label,
        decisionLabel(d),
        causeLabel(d),
        d?.comment ?? '',
        d?.at === undefined ? '' : formatDate(d.at),
      ];
    }),
  });
  const matrix = buildMatrix(optimisations);
  const scores = [5, 4, 3, 2, 1];
  const matrixGrid = table('matrix', {
    columns: [
      t('exports.report.value.cornerLabel'),
      ...[1, 2, 3, 4, 5].map((effort) =>
        t('exports.report.value.axisEffort', { score: effort }),
      ),
    ],
    rows:
      matrix.length === 0
        ? []
        : scores.map((gain) => [
            t('exports.report.value.axisGain', { score: gain }),
            ...[1, 2, 3, 4, 5].map((effort) =>
              matrix
                .filter((p) => p.gain === gain && p.effort === effort)
                .map((p) => p.code)
                .join('\n'),
            ),
          ]),
  });
  const matrixList = table('matrixList', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.optimisation'),
      t('exports.report.col.gainScore'),
      t('exports.report.col.effortScore'),
      t('exports.report.col.quickWin'),
    ],
    rows: matrix.map((p) => [
      p.code,
      p.label,
      String(p.gain),
      String(p.effort),
      t(p.quickWin ? 'exports.value.yes' : 'exports.value.no'),
    ]),
    numericColumns: [2, 3],
  });
  const accepted = optimisations.filter((o) => decisionByOpt.get(o.id)?.value === 'accepted');
  const rejected = optimisations.filter((o) => decisionByOpt.get(o.id)?.value === 'rejected');
  const toBeBlocks: DocBlock[] = [{ type: 'paragraph', text: t('exports.report.intro.toBe') }];
  if (!input.toBeClosed) toBeBlocks.push({ type: 'note', text: t('exports.report.notice.toBeOpen') });
  toBeBlocks.push(
    tableBlock(optimisationsTable),
    tableBlock(decisionsTable),
    tableBlock(matrixGrid),
    tableBlock(matrixList),
  );

  // ------------------------------------------------------------------ 5. gains
  const gainsTable = table('gains', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.optimisation'),
      t('exports.report.col.decision'),
      t('exports.report.col.gainScore'),
      t('exports.report.col.timeLow'),
      t('exports.report.col.timeHigh'),
      t('exports.report.col.costLow'),
      t('exports.report.col.costHigh'),
      t('exports.report.col.errorsLow'),
      t('exports.report.col.errorsHigh'),
      t('exports.report.col.formula'),
    ],
    rows: optimisations.map((o) => [
      o.code,
      o.label,
      decisionLabel(decisionByOpt.get(o.id)),
      String(o.gain.score),
      num(o.gain.timeHoursPerYear?.low),
      num(o.gain.timeHoursPerYear?.high),
      num(o.gain.costEurPerYear?.low),
      num(o.gain.costEurPerYear?.high),
      num(o.gain.errorsAvoidedPerYear?.low),
      num(o.gain.errorsAvoidedPerYear?.high),
      o.gain.formula,
    ]),
    numericColumns: [3, 4, 5, 6, 7, 8, 9],
  });
  const totals = [
    [t('optimisations.card.hours'), sumRange(accepted, (o) => o.gain.timeHoursPerYear)],
    [t('optimisations.card.cost'), sumRange(accepted, (o) => o.gain.costEurPerYear)],
    [t('optimisations.card.errors'), sumRange(accepted, (o) => o.gain.errorsAvoidedPerYear)],
  ] as const;
  const gainTotals = table('gainTotals', {
    columns: [
      t('exports.report.col.measure'),
      t('exports.report.col.low'),
      t('exports.report.col.high'),
      t('exports.report.col.unit'),
    ],
    rows: totals.flatMap(([name, sum]) =>
      sum === null ? [] : [[name, String(sum.low), String(sum.high), sum.unit]],
    ),
    numericColumns: [1, 2],
  });
  const assumptions = table('assumptions', {
    columns: [
      t('exports.col.code'),
      t('exports.report.col.optimisation'),
      t('exports.report.col.assumption'),
      t('exports.report.col.value'),
      t('exports.report.col.unit'),
      t('exports.report.col.origin'),
      t('exports.report.col.ref'),
    ],
    rows: optimisations.flatMap((o) =>
      o.gain.assumptions.map((a) => [
        o.code,
        o.label,
        a.label,
        String(a.value),
        a.unit,
        tk(`exports.report.assumptionOrigin.${a.origin}`),
        a.ref ?? '',
      ]),
    ),
    rowHeader: false,
    numericColumns: [3],
  });
  const gainBlocks: DocBlock[] = [
    { type: 'paragraph', text: t('exports.report.intro.gains') },
    { type: 'note', text: t('exports.report.notice.gains') },
    tableBlock(gainsTable),
    tableBlock(gainTotals),
    tableBlock(assumptions),
  ];

  // ------------------------------------------------------------------ assemblage
  const part = (id: string, blocks: DocBlock[]): DocSection => ({
    id,
    title: tk(`exports.report.part.${id}`),
    blocks,
  });
  const sourcesTable = dossier.annex.blocks.find(
    (b): b is Extract<DocBlock, { type: 'table' }> => b.type === 'table',
  );
  const annex: DocSection = {
    id: 'annex',
    title: t('exports.report.part.annex'),
    blocks: sourcesTable === undefined ? [] : [sourcesTable],
  };

  const notices = [t('exports.report.notice.noHypothesis'), t('exports.report.notice.asIsOnly')];
  if (!input.toBeClosed) notices.push(t('exports.report.notice.toBeOpen'));
  notices.push(t('exports.notice.sourcesKey'));

  const document: DossierDocument = {
    title: t('exports.report.title'),
    subtitle: t('exports.report.subtitle', {
      mission: input.mission.name,
      client: input.mission.clientName,
    }),
    language: 'fr',
    cover: [
      { label: t('exports.cover.mission'), value: input.mission.name },
      { label: t('exports.cover.client'), value: input.mission.clientName },
      {
        label: t('exports.report.cover.asIs'),
        value: t('exports.report.cover.asIsValue', { version: input.asIs.version }),
      },
      {
        label: t('exports.report.cover.toBe'),
        value: t(
          input.toBeClosed
            ? 'exports.report.cover.toBeClosedValue'
            : 'exports.report.cover.toBeOpenValue',
          { version: input.toBe.version },
        ),
      },
      { label: t('exports.cover.producedAt'), value: formatDate(input.producedAt) },
      {
        label: t('exports.report.cover.content'),
        value: t('exports.report.cover.contentValue', {
          findings: findings.length,
          optimisations: optimisations.length,
          accepted: accepted.length,
        }),
      },
    ],
    notices,
    deliverables: [
      part('analysis', analysisBlocks),
      part('as_is', asIsBlocks),
      part('diagnostic', diagnosticBlocks),
      part('to_be', toBeBlocks),
      part('gains', gainBlocks),
    ],
    annex,
    modelVersion: input.toBe.version,
  };

  const dossierTables = dossier.deliverables
    .concat(dossier.annex)
    .flatMap((s) => s.blocks.flatMap((b) => (b.type === 'table' ? [b.table] : [])));
  // Dans le classeur : la feuille « Optimisations » vient tout de suite après le dossier.
  const sheets = [
    ...dossierTables,
    asIsMap,
    findingsByFamily,
    findingsTable,
    optimisationsTable,
    decisionsTable,
    matrixGrid,
    matrixList,
    gainsTable,
    gainTotals,
    assumptions,
  ];

  return {
    document,
    sheets,
    figures: diagrams.map((diagram) => ({ id: figureId(diagram), diagram })),
    counts: {
      findings: findings.length,
      optimisations: optimisations.length,
      accepted: accepted.length,
      rejected: rejected.length,
    },
  };
}
