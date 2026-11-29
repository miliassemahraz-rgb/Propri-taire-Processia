import {
  deliverableView,
  dependentsOf,
  ENGINE_CAPABILITIES,
  type Activity,
  type BusinessModel,
  type ChangeSet,
  type Element,
  type Finding,
  type Optimisation,
} from '@processia/model';
import { buildEditChangeSet, EditPlanError } from '../edit/plan.js';
import { buildDiagnosticInput } from '../diagnostic/plan.js';
import type {
  GainInput,
  GainOutput,
  GainParameterDraft,
  GainRatioInput,
} from '../pipelines/gain.js';
import type { ChangeAction } from '../pipelines/model-edit.js';
import type {
  OptimisationAlternativeInput,
  OptimisationInput,
  OptimisationOutput,
} from '../pipelines/optimisation.js';

const MAX_FINDINGS = 40;

const byCode = (a: { code: string }, b: { code: string }): number =>
  a.code.localeCompare(b.code, 'fr', { numeric: true });

/** Macroprocessus qui porte l'élément (activité, nœud d'enchaînement, flux d'information). */
export function macroOfElement(model: BusinessModel, id: string): Activity | undefined {
  const start = model.elements[id];
  if (start === undefined) return undefined;
  let current: Element | undefined = start;
  for (let i = 0; i < 12 && current !== undefined; i += 1) {
    if (current.kind === 'activity') {
      if (current.level === 'macro') return current;
      current = current.parentId === undefined ? undefined : model.elements[current.parentId];
    } else if (current.kind === 'event' || current.kind === 'gateway') {
      current = model.elements[current.containerId];
    } else if (current.kind === 'sequence_flow') {
      current = model.elements[current.containerId];
    } else if (current.kind === 'information_flow') {
      current = current.activityId === undefined ? undefined : model.elements[current.activityId];
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** Constat que le consultant a confirmé : l'entrée d'`optimisation.propose`. */
export const isConfirmedFinding = (e: Element): e is Finding =>
  e.kind === 'finding' && (e.status.value === 'confirmed' || e.status.value === 'validated');

/** Constats confirmés qu'aucune optimisation (quel que soit son statut) ne traite encore. */
export function untreatedFindings(head: BusinessModel): Finding[] {
  const covered = new Set<string>();
  for (const e of Object.values(head.elements)) {
    if (e.kind === 'optimisation') for (const id of e.findingIds) covered.add(id);
  }
  return Object.values(head.elements)
    .filter(isConfirmedFinding)
    .filter((f) => !covered.has(f.id))
    .sort(byCode);
}

export interface OptimisationMacro {
  id: string;
  code: string;
  label: string;
  /** Constats confirmés sans optimisation de ce macroprocessus. */
  findingIds: string[];
}

/** Macroprocessus à traiter : ceux qui ont des constats confirmés sans optimisation, par code. */
export function listOptimisationMacros(head: BusinessModel): OptimisationMacro[] {
  const base = deliverableView(head);
  const byMacro = new Map<string, OptimisationMacro>();
  for (const finding of untreatedFindings(head)) {
    const location = finding.location.find((id) => macroOfElement(base, id) !== undefined);
    const macro = location === undefined ? undefined : macroOfElement(base, location);
    if (macro === undefined) continue;
    const entry = byMacro.get(macro.id) ?? {
      id: macro.id,
      code: macro.code,
      label: macro.label,
      findingIds: [],
    };
    entry.findingIds.push(finding.id);
    byMacro.set(macro.id, entry);
  }
  return [...byMacro.values()].sort(byCode);
}

/**
 * Entrée de `optimisation.propose` pour un macroprocessus : contexte réduit à sa portée (risque
 * R-2), constats confirmés encore sans optimisation, catalogue des capacités, optimisations déjà
 * proposées (pour déclarer une dépendance).
 */
export function buildOptimisationInput(
  head: BusinessModel,
  macroId: string,
  options: { findingIds?: readonly string[]; excludeOptimisationIds?: ReadonlySet<string> } = {},
): OptimisationInput {
  const base = deliverableView(head);
  const { known: _known, ...scope } = buildDiagnosticInput(base, macroId, []);
  const macro = listOptimisationMacros(head).find((m) => m.id === macroId);
  const findings = (options.findingIds ?? macro?.findingIds ?? [])
    .map((id) => head.elements[id])
    .filter((e): e is Finding => e?.kind === 'finding')
    .slice(0, MAX_FINDINGS)
    .map((f) => ({
      code: f.code,
      type: f.type,
      family: f.family,
      label: f.label,
      evidence: f.evidence ?? '',
      severity: f.severity,
      locations: f.location.flatMap((id) => {
        const code = base.elements[id]?.code;
        return code === undefined ? [] : [code];
      }),
    }));
  return {
    ...scope,
    findings,
    actors: Object.values(base.elements)
      .flatMap((e) => (e.kind === 'actor' ? [e] : []))
      .sort(byCode)
      .slice(0, 60)
      .map((a) => ({ label: a.label, category: a.category })),
    capabilities: ENGINE_CAPABILITIES.map((c) => ({ ...c })),
    existing: Object.values(head.elements)
      .filter(
        (e): e is Optimisation =>
          e.kind === 'optimisation' && options.excludeOptimisationIds?.has(e.id) !== true,
      )
      .sort(byCode)
      .map((o) => ({
        code: o.code,
        label: o.label,
        findings: o.findingIds.flatMap((id) => {
          const code = head.elements[id]?.code;
          return code === undefined ? [] : [code];
        }),
      })),
  };
}

/** Macroprocessus qui porte un constat (premier emplacement rattaché à un macroprocessus). */
export function macroOfFinding(head: BusinessModel, finding: Finding): Activity | undefined {
  const base = deliverableView(head);
  for (const id of finding.location) {
    const macro = macroOfElement(base, id);
    if (macro !== undefined) return macro;
  }
  return undefined;
}

/**
 * Entrée de `optimisation.alternative` pour une optimisation refusée : mêmes constats, même
 * macroprocessus, contexte de `optimisation.propose`, mais sans l'optimisation refusée ni celles qui
 * en dépendent. `null` si aucun constat de l'optimisation ne se rattache à un macroprocessus.
 */
export function buildAlternativeInput(
  head: BusinessModel,
  rejected: Optimisation,
  validatorComment: string | undefined,
): { macro: Activity; input: OptimisationAlternativeInput } | null {
  const findings = rejected.findingIds
    .map((id) => head.elements[id])
    .filter((e): e is Finding => e?.kind === 'finding');
  const macro = findings
    .map((f) => macroOfFinding(head, f))
    .find((m): m is Activity => m !== undefined);
  if (macro === undefined) return null;
  const nodes = Object.values(head.elements)
    .filter((e): e is Optimisation => e.kind === 'optimisation')
    .map((o) => ({ id: o.id, dependsOn: o.dependsOn }));
  const excluded = new Set([rejected.id, ...dependentsOf(nodes, rejected.id)]);
  const input = buildOptimisationInput(head, macro.id, {
    findingIds: findings.map((f) => f.id),
    excludeOptimisationIds: excluded,
  });
  return {
    macro,
    input: {
      ...input,
      rejected: {
        code: rejected.code,
        label: rejected.label,
        ...(rejected.description === undefined ? {} : { description: rejected.description }),
        ...(rejected.provenance.rationale === undefined
          ? {}
          : { rationale: rejected.provenance.rationale }),
        ...(rejected.automationType === undefined
          ? {}
          : { automationType: rejected.automationType }),
        effortJustification: rejected.effort.justification,
        touched: rejected.touchedElementIds.flatMap((id) => {
          const code = head.elements[id]?.code;
          return code === undefined ? [] : [code];
        }),
        validatorComment: validatorComment ?? '',
      },
    },
  };
}

/** Optimisation proposée, traduite en ChangeSet, avant le chiffrage des gains. */
export interface ResolvedOptimisation {
  key: string;
  label: string;
  description?: string;
  findingIds: string[];
  automationType?: NonNullable<Optimisation['automationType']>;
  capabilityIds: string[];
  /** Ce que l'optimisation change, en une phrase par modification. */
  changeSummaries: string[];
  changeSet: ChangeSet;
  touchedElementIds: string[];
  dependsOnIds: string[];
  dependsOnKeys: string[];
  effort: { drivers: Optimisation['effort']['drivers']; justification: string };
  rationale: string;
}

export interface SkippedOptimisation {
  key: string;
  reason: string;
}

function summarize(action: ChangeAction): string {
  switch (action.action) {
    case 'insert_task':
      return `Ajouter « ${action.label} » ${action.placement === 'after' ? 'après' : 'avant'} ${action.anchor}`;
    case 'reassign':
      return `Confier ${action.target} à « ${action.actor} »`;
    case 'rename':
      return `Renommer ${action.target}`;
    case 'remove':
      return `Retirer ${action.target}`;
    case 'add_exception':
      return `Ajouter « ${action.label} » à ${action.target}`;
    case 'set_indicator':
      return `Fixer l'indicateur ${action.target}`;
  }
}

/**
 * Traduit la réponse de `optimisation.propose` : les codes en identifiants, les actions en
 * ChangeSet (par du code déterministe), les dépendances en clés et identifiants. Une optimisation
 * dont les modifications ne se traduisent pas est écartée avec son motif ; ses dépendantes perdent
 * cette dépendance. Rien n'est jamais écrit dans le modèle ici.
 */
export function resolveOptimisationOutput(args: {
  head: BusinessModel;
  output: OptimisationOutput;
  aiCallId: string | null;
  at: string;
}): { resolved: ResolvedOptimisation[]; skipped: SkippedOptimisation[] } {
  const { head, output } = args;
  const base = deliverableView(head);
  const findingByCode = new Map<string, Finding>();
  for (const e of Object.values(head.elements)) {
    if (e.kind === 'finding') findingByCode.set(e.code, e);
  }
  const existingByCode = new Map<string, Optimisation>();
  for (const e of Object.values(head.elements)) {
    if (e.kind === 'optimisation') existingByCode.set(e.code, e);
  }

  const resolved: ResolvedOptimisation[] = [];
  const skipped: SkippedOptimisation[] = [];
  for (const draft of output.optimisations) {
    const findingIds = draft.findings.flatMap((code) => {
      const f = findingByCode.get(code);
      return f === undefined ? [] : [f.id];
    });
    if (findingIds.length === 0) {
      skipped.push({ key: draft.key, reason: 'Aucun constat connu.' });
      continue;
    }
    let built;
    try {
      built = buildEditChangeSet({
        model: base,
        plan: {
          explanation: draft.label,
          actions: draft.changes,
          touched: [],
        },
        instruction: draft.rationale,
        userId: null,
        aiCallId: args.aiCallId,
        at: args.at,
        as: 'ai_proposal',
        summary: `Optimisation « ${draft.label} »`.slice(0, 200),
      });
    } catch (error) {
      if (!(error instanceof EditPlanError)) throw error;
      skipped.push({ key: draft.key, reason: error.issues.map((i) => i.message).join(' ') });
      continue;
    }
    resolved.push({
      key: draft.key,
      label: draft.label,
      ...(draft.description === undefined ? {} : { description: draft.description }),
      findingIds,
      ...(draft.automationType === undefined ? {} : { automationType: draft.automationType }),
      capabilityIds: draft.capabilities,
      changeSummaries: draft.changes.map(summarize),
      changeSet: built.changeSet,
      touchedElementIds: built.touchedIds,
      dependsOnIds: draft.dependsOn.flatMap((code) => {
        const o = existingByCode.get(code);
        return o === undefined ? [] : [o.id];
      }),
      dependsOnKeys: draft.dependsOn.filter((k) => !existingByCode.has(k)),
      effort: { drivers: draft.effort.drivers, justification: draft.effort.justification },
      rationale: draft.rationale,
    });
  }
  const kept = new Set(resolved.map((r) => r.key));
  for (const r of resolved) r.dependsOnKeys = r.dependsOnKeys.filter((k) => kept.has(k));
  return { resolved, skipped };
}

/** Entrée de `gain.parameters` : l'optimisation, les indicateurs de son macroprocessus et les ratios. */
export function buildGainInput(
  head: BusinessModel,
  macroId: string,
  optimisation: ResolvedOptimisation,
  ratios: readonly GainRatioInput[],
): GainInput {
  const base = deliverableView(head);
  const scope = buildDiagnosticInput(base, macroId, []);
  return {
    optimisation: {
      label: optimisation.label,
      ...(optimisation.description === undefined ? {} : { description: optimisation.description }),
      ...(optimisation.automationType === undefined
        ? {}
        : { automationType: optimisation.automationType }),
      capabilities: optimisation.capabilityIds,
      changes: optimisation.changeSummaries,
      findings: optimisation.findingIds.flatMap((id) => {
        const f = head.elements[id];
        return f?.kind === 'finding' ? [{ type: f.type, label: f.label }] : [];
      }),
    },
    indicators: scope.indicators,
    ratios: ratios.map((r) => ({ ...r })),
  };
}

/** Paramètres de gain, avec les références d'indicateurs remplacées par les identifiants du modèle. */
export interface ResolvedGainParameters {
  volume: GainParameterDraft;
  duration: GainParameterDraft;
  share: GainParameterDraft;
  errorRate?: GainParameterDraft;
  hourlyCost: GainParameterDraft;
}

export function resolveGainOutput(head: BusinessModel, output: GainOutput): ResolvedGainParameters {
  const base = deliverableView(head);
  const idByCode = new Map<string, string>();
  for (const e of Object.values(base.elements)) {
    if (e.kind === 'indicator') idByCode.set(e.code, e.id);
  }
  const fix = (p: GainParameterDraft): GainParameterDraft =>
    p.origin === 'model_indicator' && p.ref !== undefined
      ? { ...p, ref: idByCode.get(p.ref) ?? p.ref }
      : p;
  return {
    volume: fix(output.volume),
    duration: fix(output.duration),
    share: fix(output.share),
    hourlyCost: fix(output.hourlyCost),
    ...(output.errorRate === undefined ? {} : { errorRate: fix(output.errorRate) }),
  };
}
