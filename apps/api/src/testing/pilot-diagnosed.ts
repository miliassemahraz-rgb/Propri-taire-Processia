import {
  buildDiagnosticInput,
  buildExtractionChangeSet,
  buildProcessFlowChangeSet,
  buildProcessFlowInput,
  diagnosticPipeline,
  extractionChunkPipeline,
  FakeProvider,
  listDiagnosticMacros,
  listFlowProcesses,
  matchExisting,
  mergeCandidates,
  processFlowPipeline,
  resolveDiagnosticOutput,
  runPipeline,
  summarizeModel,
  verifyChunkCandidates,
  type FakeScenario,
} from '@processia/ai';
import { buildFindingsChangeSet, runDetectors, type FindingCandidate } from '@processia/diagnostic';
import {
  applyChangeSet,
  CURRENT_SCHEMA_VERSION,
  deliverableView,
  uuidv7,
  type Activity,
  type BusinessModel,
  type ChangeSet,
  type ModelOp,
} from '@processia/model';
import {
  PILOT_DESCRIPTION,
  PILOT_DIAGNOSTIC_SCENARIOS,
  PILOT_EDIT_SCENARIOS,
  PILOT_FLOW_SCENARIOS,
  PILOT_OPTIMISATION_SCENARIOS,
  PILOT_RELANCE_TASK,
  PILOT_SCENARIOS,
  type ScenarioRequest,
} from '@processia/test-fixtures';

/**
 * Le pilote sans base de données (tests unitaires de WP-21 et WP-22) : extraction, enchaînements
 * des 45 processus et niveau 3 de la relance, le tout confirmé, puis diagnostic (détecteurs et IA)
 * dont les constats sont confirmés par le consultant. Fournisseur factice.
 */
export const PILOT_MISSION = '01900000-0000-7000-8000-000000000001';
export const PILOT_AT = '2026-11-28T10:00:00.000Z';

export const pilotProvider = new FakeProvider({
  scenarios: {
    ...(PILOT_SCENARIOS as Record<string, (req: ScenarioRequest) => unknown>),
    ...PILOT_FLOW_SCENARIOS,
    ...PILOT_DIAGNOSTIC_SCENARIOS,
    ...PILOT_EDIT_SCENARIOS,
    ...PILOT_OPTIMISATION_SCENARIOS,
  } as Record<string, FakeScenario>,
});
export const pilotDeps = { provider: pilotProvider };
export const pilotCtx = { clientId: 'client' };

let counter = 0;
const newId = (): string => {
  counter += 1;
  return uuidv7(1_700_000_000_000 + counter, new Uint8Array(10).fill(counter % 251));
};

export function applyPilot(
  model: BusinessModel,
  cs: ChangeSet,
  actor: 'ai' | 'consultant' | 'system' = 'ai',
): BusinessModel {
  const res = applyChangeSet(model, cs, { newId, at: PILOT_AT, actor, userId: 'user-1' });
  if (!res.ok) throw new Error(JSON.stringify(res.errors, null, 2));
  return res.model;
}

async function extractPilot(): Promise<BusinessModel> {
  const model: BusinessModel = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    missionId: PILOT_MISSION,
    version: 0,
    elements: {},
    rejectedHypotheses: [],
    layout: {},
  };
  const chunk = {
    chunkId: 'chunk-1',
    sourceId: '01900000-0000-7000-8000-0000000000aa',
    sourceRevision: 1,
    origin: 'free_text' as const,
    title: 'Source',
    text: PILOT_DESCRIPTION,
    locator: { paragraph: 1 },
  };
  const out = await runPipeline(
    extractionChunkPipeline,
    { chunk, model: summarizeModel(model) },
    pilotCtx,
    pilotDeps,
  );
  const merged = mergeCandidates(
    verifyChunkCandidates({ chunk, candidates: out.candidates, aiCallId: 'call' }, 0),
  );
  const built = buildExtractionChangeSet({
    model,
    ...merged,
    matches: matchExisting(merged.candidates, merged.mergedInto, model),
    discrepancies: [],
    at: PILOT_AT,
  });
  return applyPilot(model, built.changeSet as ChangeSet);
}

async function flow(
  model: BusinessModel,
  processId: string,
  mode: 'flow' | 'detail',
  detailTaskIds: string[] = [],
): Promise<BusinessModel> {
  const input = buildProcessFlowInput(model, processId, mode, detailTaskIds);
  const output = await runPipeline(processFlowPipeline, input, pilotCtx, pilotDeps);
  const built = buildProcessFlowChangeSet({
    model,
    processId,
    mode,
    detailTaskIds,
    output,
    aiCallId: 'call-flow',
    at: PILOT_AT,
    newId,
  });
  return built.changeSet === null ? model : applyPilot(model, built.changeSet);
}

/** Le consultant confirme toutes les hypothèses (champs de données compris). */
export function confirmAllHypotheses(model: BusinessModel): BusinessModel {
  const ops: ModelOp[] = [];
  for (const el of Object.values(model.elements)) {
    if (el.status.value !== 'hypothesis') continue;
    if (el.kind === 'data_object') {
      ops.push({
        op: 'update',
        id: el.id,
        set: {
          fields: el.fields.map((f) => ({
            ...f,
            status: { value: 'confirmed', decidedBy: 'user-1' },
          })),
        },
      });
    }
    ops.push({ op: 'set_status', id: el.id, status: 'confirmed' });
  }
  return applyPilot(
    model,
    { baseVersion: model.version, ops, cause: 'hypothesis_decision', summary: 'Tout confirmer' },
    'consultant',
  );
}

/** L'AS-IS du pilote : enchaînements des 45 processus et niveau 3 de la relance, confirmés. */
export async function buildPilotAsIs(): Promise<BusinessModel> {
  let model = await extractPilot();
  for (const process of listFlowProcesses(model)) {
    model = await flow(model, process.id, 'flow');
  }
  const relance = Object.values(model.elements).find(
    (e): e is Activity =>
      e.kind === 'activity' && e.level === 'task' && e.label === PILOT_RELANCE_TASK,
  ) as Activity;
  model = await flow(model, relance.parentId as string, 'detail', [relance.id]);
  return confirmAllHypotheses(model);
}

/** Diagnostic de l'AS-IS : détecteurs puis un appel par macroprocessus (constats en hypothèse). */
export async function diagnosePilot(asIs: BusinessModel): Promise<BusinessModel> {
  let head = asIs;
  const base = deliverableView(head);
  const rules = runDetectors(base);
  const write = (candidates: readonly FindingCandidate[], aiCallId: string | null): void => {
    const built = buildFindingsChangeSet({
      model: head,
      candidates,
      at: PILOT_AT,
      aiCallId,
      summary: 'Diagnostic',
    });
    if (built.changeSet !== null) {
      head = applyPilot(head, built.changeSet, aiCallId === null ? 'system' : 'ai');
    }
  };
  write(rules, null);
  for (const macro of listDiagnosticMacros(base)) {
    const present = Object.values(head.elements).flatMap((e) => (e.kind === 'finding' ? [e] : []));
    const input = buildDiagnosticInput(base, macro.id, [...rules, ...present]);
    const output = await runPipeline(diagnosticPipeline, input, pilotCtx, pilotDeps);
    write(resolveDiagnosticOutput(base, macro.id, output), 'call-diag');
  }
  return head;
}

/** Le consultant confirme tous les constats : l'entrée d'`optimisation.propose`. */
export function confirmFindings(model: BusinessModel): BusinessModel {
  const ops: ModelOp[] = Object.values(model.elements)
    .filter((e) => e.kind === 'finding' && e.status.value === 'hypothesis')
    .map((e) => ({ op: 'set_status', id: e.id, status: 'confirmed' }) as ModelOp);
  return applyPilot(
    model,
    {
      baseVersion: model.version,
      ops,
      cause: 'hypothesis_decision',
      summary: 'Constats confirmés',
    },
    'consultant',
  );
}
