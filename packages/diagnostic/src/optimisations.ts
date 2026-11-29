import type {
  BusinessModel,
  ChangeSet,
  EffortEstimate,
  Element,
  GainEstimate,
  Optimisation,
  Provenance,
} from '@processia/model';

/**
 * Optimisation proposée, avant d'être écrite dans le modèle : produite par le pipeline
 * `optimisation.propose` (traduit en ChangeSet par du code), puis chiffrée par `gains.ts`.
 */
export interface OptimisationCandidate {
  /** Clé locale au lot : les autres candidats s'en servent pour déclarer une dépendance. */
  key: string;
  label: string;
  description?: string;
  /** Constats traités (identifiants d'éléments du modèle) : au moins un. */
  findingIds: string[];
  automationType?: NonNullable<Optimisation['automationType']>;
  /** Optimisation refusée que celle-ci remplace (alternative, WP-23) : un élément du modèle. */
  alternativeOf?: string;
  /** Modifications de l'AS-IS : ajouts en identifiants temporaires locaux (`tmp:n`). */
  changeSet: ChangeSet;
  touchedElementIds: string[];
  /** Optimisations déjà dans le modèle dont celle-ci dépend. */
  dependsOnIds: string[];
  /** Clés des autres candidats du lot dont celle-ci dépend. */
  dependsOnKeys: string[];
  gain: GainEstimate;
  effort: EffortEstimate;
  /** Justification lisible de la proposition (provenance). */
  rationale: string;
}

export interface OptimisationsBuild {
  /** `null` : rien à écrire. */
  changeSet: ChangeSet | null;
  created: number;
  /** Candidats ignorés : déjà proposés (ou déjà rejetés). */
  duplicates: number;
  /** Candidats ignorés : un constat visé n'existe pas dans le modèle. */
  unlocated: number;
}

const norm = (s: string): string =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** Clé de rapprochement : mêmes constats et même libellé. */
export const optimisationKey = (o: { label: string; findingIds: readonly string[] }): string =>
  `${[...o.findingIds].sort().join(',')}|${norm(o.label)}`;

/** Constats déjà traités par une optimisation (quel que soit son statut). */
export function coveredFindingIds(model: BusinessModel): Set<string> {
  const ids = new Set<string>();
  for (const e of Object.values(model.elements)) {
    if (e.kind === 'optimisation') for (const id of e.findingIds) ids.add(id);
  }
  return ids;
}

/**
 * ChangeSet `optimisation` (spécification 4.4) : chaque optimisation est une hypothèse de l'IA que
 * le consultant confirme ou rejette. Un candidat déjà présent ou déjà rejeté n'est pas reproposé ; un
 * candidat dont un constat n'existe plus est ignoré. Les dépendances entre candidats passent par des
 * identifiants temporaires que le serveur résout.
 */
export function buildOptimisationsChangeSet(input: {
  model: BusinessModel;
  candidates: readonly OptimisationCandidate[];
  at: string;
  aiCallId?: string | null;
  summary: string;
}): OptimisationsBuild {
  const { model, at } = input;
  const result: OptimisationsBuild = { changeSet: null, created: 0, duplicates: 0, unlocated: 0 };
  const known = new Map<string, string | null>();
  const add = (e: Element, id: string | null): void => {
    if (e.kind === 'optimisation') known.set(optimisationKey(e), id);
  };
  for (const e of Object.values(model.elements)) add(e, e.id);
  for (const r of model.rejectedHypotheses) add(r.element, null);

  const idByKey = new Map<string, string>();
  const accepted: { candidate: OptimisationCandidate; tmpId: string }[] = [];
  for (const c of input.candidates) {
    if (
      c.findingIds.length === 0 ||
      c.findingIds.some((id) => model.elements[id]?.kind !== 'finding')
    ) {
      result.unlocated += 1;
      continue;
    }
    const key = optimisationKey(c);
    if (known.has(key)) {
      result.duplicates += 1;
      const existing = known.get(key);
      if (existing !== null && existing !== undefined) idByKey.set(c.key, existing);
      continue;
    }
    const tmpId = `tmp:${accepted.length + 1}`;
    known.set(key, tmpId);
    idByKey.set(c.key, tmpId);
    accepted.push({ candidate: c, tmpId });
  }

  const ops: ChangeSet['ops'] = [];
  for (const { candidate: c, tmpId } of accepted) {
    const provenance: Provenance = {
      origin: 'ai_knowledge',
      refs: [],
      rationale: c.rationale,
      ...(input.aiCallId === undefined || input.aiCallId === null
        ? {}
        : { aiCallId: input.aiCallId }),
      author: { type: 'ai' },
      at,
    };
    const dependsOn = [
      ...new Set([
        ...c.dependsOnIds.filter((id) => model.elements[id]?.kind === 'optimisation'),
        ...c.dependsOnKeys.flatMap((k) => {
          const id = idByKey.get(k);
          return id === undefined || id === tmpId ? [] : [id];
        }),
      ]),
    ];
    const optimisation: Optimisation = {
      id: tmpId,
      code: '',
      kind: 'optimisation',
      label: c.label,
      ...(c.description === undefined ? {} : { description: c.description }),
      provenance,
      status: { value: 'hypothesis' },
      meta: { createdInVersion: 0, updatedInVersion: 0 },
      findingIds: c.findingIds,
      ...(c.alternativeOf === undefined || model.elements[c.alternativeOf]?.kind !== 'optimisation'
        ? {}
        : { alternativeOf: c.alternativeOf }),
      ...(c.automationType === undefined ? {} : { automationType: c.automationType }),
      changeSet: c.changeSet,
      touchedElementIds: c.touchedElementIds,
      dependsOn,
      gain: c.gain,
      effort: c.effort,
    };
    ops.push({ op: 'add', element: optimisation });
    result.created += 1;
  }
  if (ops.length > 0) {
    result.changeSet = {
      baseVersion: model.version,
      ops,
      cause: 'optimisation',
      summary: input.summary,
    };
  }
  return result;
}
