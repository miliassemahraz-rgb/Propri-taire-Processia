import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type {
  CascadePreviewDto,
  CloseToBeResult,
  DecisionResult,
  ExportArtifactDto,
  ExportFormat,
  ExportsOverviewDto,
  FlowOverviewDto,
  PresignedUrlDto,
  RunDto,
  StartDiagnosticResult,
  StartExportResult,
  StartOptimisationsResult,
  SubmissionDto,
  ToBeReviewDto,
} from '@processia/contracts';
import { resetTestDatabase, resolveDbUrls, SEED_IDS, seedDevelopment } from '@processia/db';
import { messages } from '@processia/i18n';
import { renderSvgs } from '@processia/exports';
import {
  dependencyChains,
  type Activity,
  type BusinessModel,
  type Element,
  type Optimisation,
} from '@processia/model';
import { PILOT_DESCRIPTION, PILOT_RELANCE_TASK } from '@processia/test-fixtures';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import pg from 'pg';
import { extractText, getDocumentProxy } from 'unpdf';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { JobsService } from '../jobs/jobs.service.js';
import { TestClient } from '../testing/http-client.js';

// Intégration WP-24 : exige `pnpm services:up` (PostgreSQL, MinIO, Mailpit) et un Chromium
// (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH). Application Nest réelle sur HTTP, worker pg-boss dans le
// même processus, fournisseur IA factice (pilote). `WP24_SAMPLES_DIR=<dossier>` écrit des
// échantillons (rapport DOCX, PDF, XLSX et ZIP BPMN).

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const base = `/missions/${MISSION}`;
const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
const SAMPLES = process.env['WP24_SAMPLES_DIR'];

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let consultantA: TestClient;
let validator: TestClient;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  const env = loadEnv({
    ...process.env,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(RATE_LIMIT_OPTIONS)
    .useValue({ limit: 10_000, windowMs: 60_000 })
    .compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
  await app.get(JobsService).startConsuming();
  consultantA = await client().signIn('consultante1@processia.local');
  validator = await client().signIn('validateur@processia.local');
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
});

async function setDescription(text: string): Promise<void> {
  const doc = new Y.Doc();
  doc.getXmlFragment('description').insert(
    0,
    text.split('\n\n').map((part) => {
      const p = new Y.XmlElement('paragraph');
      p.insert(0, [new Y.XmlText(part)]);
      return p;
    }),
  );
  await admin.query(
    `insert into yjs_documents (name, mission_id, state) values ($1, $2, $3)
     on conflict (name) do update set state = excluded.state, updated_at = now()`,
    [`mission:${MISSION}:workspace`, MISSION, Buffer.from(Y.encodeStateAsUpdate(doc))],
  );
}

async function waitRun(runId: string): Promise<RunDto> {
  for (let i = 0; i < 3000; i += 1) {
    const res = await consultantA.call('GET', `${base}/runs/${runId}`);
    const run = res.body as RunDto;
    if (res.status === 200 && (run.status === 'succeeded' || run.status === 'failed')) return run;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Exécution non terminée.');
}

async function head(): Promise<BusinessModel> {
  const res = await consultantA.call('GET', `${base}/model`);
  expect(res.status).toBe(200);
  return (res.body as { model: BusinessModel }).model;
}

const list = (m: BusinessModel): Element[] => Object.values(m.elements);
const optimisationsOf = (m: BusinessModel): Optimisation[] =>
  list(m)
    .filter((e): e is Optimisation => e.kind === 'optimisation')
    .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }));

const overview = async (): Promise<ExportsOverviewDto> =>
  (await consultantA.call('GET', `${base}/exports/overview`)).body as ExportsOverviewDto;

/** Lance le rapport et attend sa fin ; retourne l'artefact et ses octets (URL présignée). */
async function reportAs(
  format: ExportFormat,
): Promise<{ start: StartExportResult; artifact: ExportArtifactDto; bytes: Buffer }> {
  const started = await consultantA.call('POST', `${base}/exports/report`, { format });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const start = started.body as StartExportResult;
  const done = await waitRun(start.runId);
  expect(done, JSON.stringify(done)).toMatchObject({ kind: 'export', status: 'succeeded' });
  const reports = (await consultantA.call('GET', `${base}/exports/report`))
    .body as ExportArtifactDto[];
  const artifact = reports.find(
    (a) => a.format === format && a.modelVersion === start.modelVersion,
  );
  if (artifact === undefined) throw new Error('Rapport absent de la liste.');
  const url = (await consultantA.call('GET', `${base}/exports/${artifact.id}/download-url`))
    .body as PresignedUrlDto;
  const file = await fetch(url.url);
  expect(file.status).toBe(200);
  return { start, artifact, bytes: Buffer.from(await file.arrayBuffer()) };
}

const PART_TITLES = [
  messages.exports.report.part.analysis,
  messages.exports.report.part.as_is,
  messages.exports.report.part.diagnostic,
  messages.exports.report.part.to_be,
  messages.exports.report.part.gains,
];

async function docxHeadings(
  bytes: Buffer,
): Promise<{ html: string; headings: { level: number; text: string }[] }> {
  const html = (await mammoth.convertToHtml({ buffer: bytes })).value;
  const headings = [...html.matchAll(/<h([123])>(.*?)<\/h\1>/g)].map((m) => ({
    level: Number(m[1]),
    text: (m[2] ?? '').replace(/<[^>]+>/g, ''),
  }));
  return { html, headings };
}

const xsd = join(
  dirname(
    createRequire(
      fileURLToPath(new URL('../../../../packages/bpmn/package.json', import.meta.url)),
    ).resolve('bpmn-moddle/package.json'),
  ),
  'resources/bpmn/xsd/BPMN20.xsd',
);
const hasXmllint = spawnSync('xmllint', ['--version']).status === 0;

let round1: SubmissionDto;
let chain: { a: Optimisation; b: Optimisation; c: Optimisation };
let compositionVersion = 0;
let asIsVersion = 0;

describe('WP-24 : rapport de mission et export BPMN', () => {
  it('avant la validation du dossier : rapport et ZIP BPMN sont verrouillés (409 PHASE_LOCKED)', async () => {
    const zip = await consultantA.download(`${base}/exports/bpmn.zip?scope=as_is`);
    expect(zip.status).toBe(409);
    expect(zip.body.code).toBe('PHASE_LOCKED');
    const report = await consultantA.call('POST', `${base}/exports/report`, { format: 'docx' });
    expect(report.status).toBe(409);
    expect(report.body.code).toBe('PHASE_LOCKED');
    expect((await overview()).asIsVersion).toBeNull();
  });

  it('prépare le pilote : AS-IS validé, diagnostic, optimisations confirmées, TO-BE soumis', async () => {
    await setDescription(PILOT_DESCRIPTION);
    const analysed = await consultantA.call('POST', `${base}/analysis/extractions`, {});
    expect((await waitRun(analysed.body.runId)).status).toBe('succeeded');
    const dossier = await consultantA.call('POST', `${base}/submissions`, {
      kind: 'analysis_dossier',
    });
    expect(
      (
        await validator.call(
          'POST',
          `${base}/submissions/${(dossier.body as SubmissionDto).id}/validate`,
          {},
        )
      ).status,
    ).toBe(200);

    // Dossier validé, AS-IS pas encore : l'export BPMN et le rapport attendent l'AS-IS.
    const early = await consultantA.download(`${base}/exports/bpmn.zip?scope=as_is`);
    expect(early.status).toBe(409);
    expect(early.body.details).toMatchObject({ reason: 'AS_IS_NOT_VALIDATED' });
    expect(
      (await consultantA.call('POST', `${base}/exports/report`, { format: 'xlsx' })).status,
    ).toBe(409);

    const flows = await consultantA.call('POST', `${base}/mapping/flows`, {});
    expect((await waitRun(flows.body.runId)).status).toBe('succeeded');
    const relance = list(await head()).find(
      (e): e is Activity =>
        e.kind === 'activity' && e.level === 'task' && e.label === PILOT_RELANCE_TASK,
    ) as Activity;
    const detail = await consultantA.call('POST', `${base}/mapping/flows`, {
      detailTaskIds: [relance.id],
    });
    expect((await waitRun(detail.body.runId)).status).toBe('succeeded');
    const state = (await consultantA.call('GET', `${base}/mapping/processes`))
      .body as FlowOverviewDto;
    for (const process of state.processes) {
      await consultantA.call('POST', `${base}/mapping/processes/${process.id}/decision`, {
        decision: 'accept',
      });
    }
    await consultantA.call('POST', `${base}/mapping/processes/${relance.parentId}/decision`, {
      decision: 'accept',
      taskId: relance.id,
    });
    const asIs = await consultantA.call('POST', `${base}/submissions`, { kind: 'as_is' });
    asIsVersion = (asIs.body as SubmissionDto).modelVersion;
    expect(
      (
        await validator.call(
          'POST',
          `${base}/submissions/${(asIs.body as SubmissionDto).id}/validate`,
          {},
        )
      ).status,
    ).toBe(200);
    const diagnostic = await consultantA.call('POST', `${base}/diagnostic/runs`, {});
    expect((await waitRun((diagnostic.body as StartDiagnosticResult).runId)).status).toBe(
      'succeeded',
    );
    for (const finding of list(await head()).filter((e) => e.kind === 'finding')) {
      const res = await consultantA.call('POST', `${base}/elements/${finding.id}/decision`, {
        decision: 'accept',
      });
      expect((res.body as DecisionResult).outcome).toBe('confirmed');
    }
    const proposed = await consultantA.call('POST', `${base}/optimisations/runs`, {});
    expect((await waitRun((proposed.body as StartOptimisationsResult).runId)).status).toBe(
      'succeeded',
    );
    for (const o of optimisationsOf(await head())) {
      const res = await consultantA.call('POST', `${base}/optimisations/${o.id}/confirm`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const submitted = await consultantA.call('POST', `${base}/submissions`, { kind: 'to_be' });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    round1 = submitted.body as SubmissionDto;

    const all = optimisationsOf(await head());
    const chains = dependencyChains(all);
    const c = all.find((o) => (chains.get(o.id) ?? []).length >= 2) as Optimisation;
    const b = all.find((o) => o.id === c.dependsOn[0]) as Optimisation;
    const a = all.find((o) => o.id === b.dependsOn[0]) as Optimisation;
    chain = { a, b, c };
  }, 600_000);

  it('seuls les consultants produisent le rapport et l’export BPMN (validateur : 403)', async () => {
    expect(
      (await validator.call('POST', `${base}/exports/report`, { format: 'docx' })).status,
    ).toBe(403);
    expect((await validator.download(`${base}/exports/bpmn.zip?scope=as_is`)).status).toBe(403);
    expect((await validator.call('GET', `${base}/exports/overview`)).status).toBe(403);
    expect((await validator.call('GET', `${base}/exports/report`)).status).toBe(403);
    expect((await consultantA.download(`${base}/exports/bpmn.zip?scope=autre`)).status).toBe(400);
  });

  it('AS-IS validé, TO-BE non clos : le rapport le dit, le ZIP du TO-BE est refusé', async () => {
    const state = await overview();
    expect(state).toMatchObject({ asIsVersion, toBeVersion: null });
    expect(state.optimisationCount).toBe(optimisationsOf(await head()).length);
    expect(state.findingCount).toBeGreaterThan(0);

    const toBe = await consultantA.download(`${base}/exports/bpmn.zip?scope=to_be`);
    expect(toBe.status).toBe(409);
    expect(toBe.body.details).toMatchObject({ reason: 'TO_BE_NOT_CLOSED' });

    const { bytes, artifact } = await reportAs('docx');
    expect(artifact.filename).toMatch(/^rapport-mission-.*-v\d+\.docx$/);
    const { headings, html } = await docxHeadings(bytes);
    const level1 = headings.filter((h) => h.level === 1).map((h) => h.text);
    for (const title of PART_TITLES) expect(level1).toContain(title);
    expect(html).toContain(messages.exports.report.notice.toBeOpen.slice(0, 40));
    // Le rapport n'est pas un export du dossier : il n'apparaît pas dans la liste des livrables.
    const dossier = (await consultantA.call('GET', `${base}/exports`)).body as ExportArtifactDto[];
    expect(dossier.find((a) => a.id === artifact.id)).toBeUndefined();
  }, 240_000);

  it('critère 3 : le ZIP BPMN de l’AS-IS passe le XSD et l’import bpmn-js', async () => {
    const res = await consultantA.download(`${base}/exports/bpmn.zip?scope=as_is`);
    expect(res.status, res.bytes.toString('utf8').slice(0, 300)).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/zip');
    expect(res.headers.get('content-disposition')).toMatch(/bpmn-as-is-.*-v\d+\.zip/);
    expect(res.headers.get('x-model-version')).toBe(String(asIsVersion));
    await checkBpmnZip(res.bytes, 'as-is');
  }, 300_000);

  it('critère 1 du TO-BE : refuser A (cascade B, C), accepter le reste, clore', async () => {
    const preview = await validator.call(
      'GET',
      `${base}/submissions/${round1.id}/to-be/optimisations/${chain.a.id}/cascade`,
    );
    const announced = (preview.body as CascadePreviewDto).affected;
    const refused = await validator.call(
      'POST',
      `${base}/submissions/${round1.id}/to-be/optimisations/${chain.a.id}/decision`,
      {
        value: 'rejected',
        comment: 'Trop lourd à déployer',
        cascadeIds: announced.map((x) => x.id),
      },
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(200);
    for (const o of optimisationsOf(await head())) {
      if ([chain.a.id, chain.b.id, chain.c.id].includes(o.id)) continue;
      const res = await validator.call(
        'POST',
        `${base}/submissions/${round1.id}/to-be/optimisations/${o.id}/decision`,
        { value: 'accepted', comment: `Accepté ${o.code}` },
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const review = (await validator.call('GET', `${base}/submissions/${round1.id}/to-be`))
      .body as ToBeReviewDto;
    expect(review.counts.undecided).toBe(0);
    const closed = await validator.call('POST', `${base}/submissions/${round1.id}/to-be/close`, {});
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    compositionVersion = (closed.body as CloseToBeResult).version;
    expect((await overview()).toBeVersion).toBe(compositionVersion);
  }, 240_000);

  it('critère 3 : le ZIP BPMN du TO-BE passe le XSD et l’import bpmn-js', async () => {
    const res = await consultantA.download(`${base}/exports/bpmn.zip?scope=to_be`);
    expect(res.status, res.bytes.toString('utf8').slice(0, 300)).toBe(200);
    expect(res.headers.get('x-model-version')).toBe(String(compositionVersion));
    await checkBpmnZip(res.bytes, 'to-be');
  }, 300_000);

  it('critère 1 : le rapport Word contient les 5 parties et un diagramme par niveau 0 à 2', async () => {
    const { bytes, start } = await reportAs('docx');
    expect(start.modelVersion).toBe(compositionVersion);
    const { headings } = await docxHeadings(bytes);
    const level1 = headings.filter((h) => h.level === 1).map((h) => h.text);
    for (const title of PART_TITLES) expect(level1).toContain(title);
    const figures = headings.filter((h) => h.level === 3 && /^Niveau [012] :/.test(h.text));
    for (const level of ['0', '1', '2']) {
      expect(
        figures.some((f) => f.text.startsWith(`Niveau ${level} :`)),
        level,
      ).toBe(true);
    }
    const zip = await JSZip.loadAsync(bytes);
    const document = (await zip.file('word/document.xml')?.async('string')) ?? '';
    expect(document.match(/<w:drawing>/g)?.length).toBe(figures.length);
    const media = Object.keys(zip.files).filter((n) => /^word\/media\/.*\.png$/.test(n));
    expect(media.length).toBeGreaterThanOrEqual(3);
    for (const name of media.slice(0, 3)) {
      const png = await zip.file(name)?.async('uint8array');
      expect(
        Buffer.from(png ?? [])
          .subarray(1, 4)
          .toString('latin1'),
      ).toBe('PNG');
    }
    // Les décisions du validateur et la cascade figurent dans le rapport.
    const text = (await mammoth.extractRawText({ buffer: bytes })).value;
    expect(text).toContain('Trop lourd à déployer');
    expect(text).toContain(`Cascade depuis ${chain.a.code}`);
    expect(text).not.toContain(messages.exports.report.notice.toBeOpen);
    if (SAMPLES !== undefined) {
      mkdirSync(SAMPLES, { recursive: true });
      writeFileSync(join(SAMPLES, 'rapport-mission-pilote.docx'), bytes);
    }
  }, 300_000);

  it('critère 2 : le rapport PDF a des signets (parties, diagrammes) et du texte', async () => {
    const { bytes } = await reportAs('pdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const outline = (await pdf.getOutline()) as { title: string; items: unknown[] }[] | null;
    expect(outline, 'le PDF doit avoir des signets').not.toBeNull();
    const titles = (items: { title: string; items: unknown[] }[]): string[] =>
      items.flatMap((i) => [i.title, ...titles(i.items as { title: string; items: unknown[] }[])]);
    const all = titles(outline ?? []);
    for (const title of PART_TITLES) expect(all).toContain(title);
    expect(all.some((x) => x.startsWith('Niveau 0 :'))).toBe(true);
    expect(all.some((x) => x.startsWith('Niveau 1 :'))).toBe(true);
    expect(all.some((x) => x.startsWith('Niveau 2 :'))).toBe(true);
    const { text } = await extractText(pdf, { mergePages: true });
    expect(text.replace(/\s+/g, ' ')).toContain(messages.exports.report.title);
    expect(Buffer.from(bytes).includes('/StructTreeRoot')).toBe(true);
    if (SAMPLES !== undefined) writeFileSync(join(SAMPLES, 'rapport-mission-pilote.pdf'), bytes);
  }, 300_000);

  it('l’Excel contient la feuille « Optimisations » complète et les tableaux du dossier', async () => {
    const { bytes, artifact } = await reportAs('xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes as unknown as ArrayBuffer);
    const names = workbook.worksheets.map((w) => w.name);
    for (const expected of [
      messages.exports.sheet.raci,
      messages.exports.sheet.rules,
      messages.exports.sheet.dataFields,
      messages.exports.report.sheet.findings,
      messages.exports.report.sheet.optimisations,
      messages.exports.report.sheet.decisions,
      messages.exports.report.sheet.matrix,
      messages.exports.report.sheet.gains,
      messages.exports.report.sheet.assumptions,
    ]) {
      expect(names).toContain(expected);
    }
    const all = optimisationsOf(await head());
    const sheet = workbook.getWorksheet(messages.exports.report.sheet.optimisations);
    expect((sheet?.rowCount ?? 0) - 1).toBe(all.length);
    const rows = Array.from({ length: all.length }, (_, i) => sheet?.getRow(i + 2));
    const decisionOf = (code: string): unknown =>
      rows.find((r) => r?.getCell(1).value === code)?.getCell(13).value;
    expect(decisionOf(chain.a.code)).toBe(messages.exports.report.decision.rejected);
    expect(decisionOf(chain.c.code)).toBe(messages.exports.report.decision.rejected);
    const accepted = rows.filter(
      (r) => r?.getCell(13).value === messages.exports.report.decision.accepted,
    );
    expect(accepted.length).toBe(all.length - 3);
    // Note de gain numérique, constat renseigné.
    expect(typeof rows[0]?.getCell(5).value).toBe('number');
    expect(String(rows[0]?.getCell(3).value ?? '').length).toBeGreaterThan(0);
    // Même version, mêmes octets : l'empreinte ne change pas d'un rapport à l'autre.
    const again = await reportAs('xlsx');
    expect(again.artifact.sha256).toBe(artifact.sha256);
    if (SAMPLES !== undefined) writeFileSync(join(SAMPLES, 'rapport-mission-pilote.xlsx'), bytes);
  }, 300_000);
});

/** Chaque fichier du ZIP : XSD BPMN 2.0 (xmllint) puis import dans bpmn-js sans avertissement. */
async function checkBpmnZip(bytes: Buffer, label: string): Promise<void> {
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).filter((n) => n.endsWith('.bpmn'));
  expect(names).toContain('L0.bpmn');
  expect(names).toContain('cartographie-complete.bpmn');
  expect(names.filter((n) => n.startsWith('L1-')).length).toBeGreaterThan(5);
  expect(names.filter((n) => n.startsWith('L2-')).length).toBeGreaterThan(20);
  const dir = mkdtempSync(join(tmpdir(), `wp24-${label}-`));
  try {
    const items: { id: string; xml: string }[] = [];
    for (const name of names) {
      const xml = (await zip.file(name)?.async('string')) ?? '';
      writeFileSync(join(dir, name), xml);
      if (name !== 'cartographie-complete.bpmn') items.push({ id: name, xml });
    }
    if (hasXmllint) {
      for (const name of names) {
        const lint = spawnSync('xmllint', ['--noout', '--schema', xsd, join(dir, name)], {
          encoding: 'utf8',
        });
        expect(lint.stderr, name).toContain('validates');
      }
    }
    // L'import lève une erreur au moindre avertissement de bpmn-js.
    const svgs = await renderSvgs(items, { executablePath });
    expect(svgs.size).toBe(items.length);
    const combined = await renderSvgs(
      [
        {
          id: 'combined',
          xml: (await zip.file('cartographie-complete.bpmn')?.async('string')) ?? '',
        },
      ],
      { executablePath },
    );
    expect(combined.size).toBe(1);
    if (SAMPLES !== undefined) {
      mkdirSync(SAMPLES, { recursive: true });
      writeFileSync(join(SAMPLES, `bpmn-${label}-pilote.zip`), bytes);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
