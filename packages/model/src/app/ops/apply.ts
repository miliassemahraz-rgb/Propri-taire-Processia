import { isTempId, uuidv7 } from '../../ids.js';
import { PROVISIONAL_CODE_PREFIX } from '../../ops/apply.js';
import { deepEqual } from '../../ops/diff.js';
import { transitionStatus, type TransitionContext } from '../../ops/status.js';
import type { ApplyOptions, IntegrityError, StatusActor } from '../../ops/types.js';
import type { AppModel } from '../schema/app-model.js';
import type { AppChangeSet, AppModelOp } from '../schema/change-set.js';
import { APP_ELEMENT_SCHEMAS, type AppElement } from '../schema/element.js';
import { nextAppCode } from './codes.js';
import { checkAppCoherence, type AppCoherenceIssue } from './coherence.js';
import { diffAppModel, type AppModelDiff } from './diff.js';
import { collectAppRefs } from './refs.js';

export type AppApplyResult =
  | { ok: true; model: AppModel; diff: AppModelDiff; warnings: AppCoherenceIssue[] }
  | { ok: false; errors: IntegrityError[] };

const EPOCH = '1970-01-01T00:00:00.000Z';
const IMMUTABLE = new Set(['id', 'kind', 'status', 'meta']);
/** Propriétés dont la modification n'est pas un changement de contenu (pas de retour de `validated`). */
const NON_CONTENT = new Set(['fieldProvenance', 'tags']);

type Obj = Record<string, unknown>;

/** Identifiants déterministes (UUID v7 bien formés) : empreinte FNV-1a de la mission et du rang. */
function deterministicIds(seed: string): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    const bytes = new Uint8Array(10);
    let h = 0x811c9dc5;
    const text = `${seed}#${counter}`;
    for (let i = 0; i < bytes.length; i++) {
      for (let j = 0; j < text.length; j++) {
        h ^= text.charCodeAt(j) + i;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      bytes[i] = h & 0xff;
    }
    return uuidv7(0, bytes);
  };
}

/** Remplace récursivement les identifiants temporaires. */
function mapTempIds(value: unknown, map: Map<string, string>, unknown_: Set<string>): unknown {
  if (typeof value === 'string') {
    if (!isTempId(value)) return value;
    const r = map.get(value);
    if (r === undefined) unknown_.add(value);
    return r ?? value;
  }
  if (Array.isArray(value)) return value.map((v) => mapTempIds(v, map, unknown_));
  if (typeof value === 'object' && value !== null) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapTempIds(v, map, unknown_);
    return out;
  }
  return value;
}

function authorActor(el: AppElement): StatusActor {
  const t = el.provenance.author.type;
  return t === 'ai' ? 'ai' : t === 'system' ? 'system' : 'consultant';
}

/**
 * Applique un ChangeSet à un modèle d'application. Fonction pure : produit un nouveau modèle
 * (version + 1), la différence et les avertissements de cohérence nouveaux, ou la liste des
 * erreurs d'intégrité (aucune opération n'est alors appliquée). Mêmes règles que
 * `applyChangeSet` du modèle métier : identifiants temporaires résolus, transitions de statut
 * contrôlées, élément `validated` qui redevient `confirmed` quand son contenu change, références
 * entre éléments vérifiées.
 */
export function applyAppChangeSet(
  model: AppModel,
  cs: AppChangeSet,
  options: ApplyOptions = {},
): AppApplyResult {
  const errors: IntegrityError[] = [];
  const err = (e: IntegrityError): void => {
    errors.push(e);
  };
  const newVersion = model.version + 1;
  const at = options.at ?? EPOCH;

  if (cs.baseVersion !== model.version) {
    return {
      ok: false,
      errors: [
        {
          code: 'STALE_BASE_VERSION',
          message: `Le ChangeSet part de la version ${cs.baseVersion}, le modèle est en version ${model.version}`,
        },
      ],
    };
  }

  // 1. Résolution des identifiants temporaires.
  const gen = options.newId ?? deterministicIds(`${model.missionId}:app:${model.version}`);
  const freshId = (used: (id: string) => boolean): string => {
    let id = gen();
    while (used(id)) id = gen();
    return id;
  };
  const tempMap = new Map<string, string>();
  const reserved = new Set<string>();
  cs.ops.forEach((op, opIndex) => {
    if (op.op !== 'add' || !isTempId(op.element.id)) return;
    if (tempMap.has(op.element.id)) {
      err({
        code: 'DUPLICATE_TEMP_ID',
        message: `Identifiant temporaire dupliqué : ${op.element.id}`,
        opIndex,
        elementId: op.element.id,
      });
      return;
    }
    const id = freshId((x) => x in model.elements || reserved.has(x));
    reserved.add(id);
    tempMap.set(op.element.id, id);
  });
  const unknownTemps = new Set<string>();
  const ops = mapTempIds(cs.ops, tempMap, unknownTemps) as AppModelOp[];
  for (const t of unknownTemps) {
    err({
      code: 'UNKNOWN_TEMP_ID',
      message: `Identifiant temporaire non défini : ${t}`,
      targetId: t,
    });
  }
  if (errors.length > 0) return { ok: false, errors };

  // 2. Application des opérations sur une copie de travail.
  const elements: Record<string, AppElement> = { ...model.elements };
  const rejected = [...model.rejectedHypotheses];
  const removedIds = new Set<string>();
  const codes = new Set(Object.values(elements).map((e) => e.code));
  let toBeVersion = model.toBeVersion;

  const parse = (el: AppElement, opIndex: number): boolean => {
    const schema = APP_ELEMENT_SCHEMAS[el.kind as AppElement['kind']];
    if (schema === undefined) {
      err({
        code: 'SCHEMA_VIOLATION',
        message: `Type d'élément inconnu : ${String((el as { kind?: unknown }).kind)}`,
        opIndex,
        elementId: el.id,
      });
      return false;
    }
    const r = schema.safeParse(el);
    if (r.success) return true;
    for (const issue of r.error.issues) {
      err({
        code: 'SCHEMA_VIOLATION',
        message: issue.message,
        opIndex,
        elementId: el.id,
        path: issue.path.join('.'),
      });
    }
    return false;
  };

  const ctxFor = (
    actor: StatusActor,
    extra: Partial<TransitionContext> = {},
  ): TransitionContext => ({
    actor,
    at,
    ...(options.userId ? { userId: options.userId } : {}),
    ...(options.submissionId ? { submissionId: options.submissionId } : {}),
    ...extra,
  });

  const unknownElement = (id: string, opIndex: number): void =>
    err({ code: 'UNKNOWN_ELEMENT', message: `Élément inconnu : ${id}`, opIndex, elementId: id });

  ops.forEach((op, opIndex) => {
    switch (op.op) {
      case 'add': {
        const el = structuredClone(op.element) as AppElement;
        if (el.id in elements || removedIds.has(el.id)) {
          err({
            code: 'ID_COLLISION',
            message: `Identifiant déjà utilisé : ${el.id}`,
            opIndex,
            elementId: el.id,
          });
          return;
        }
        const t = transitionStatus(
          null,
          el.status.value,
          ctxFor(authorActor(el), {
            hasVerifiedSource: el.provenance.refs.length > 0,
            hasRationale: el.provenance.rationale !== undefined,
          }),
        );
        if (!t.ok) {
          err({ code: 'FORBIDDEN_TRANSITION', message: t.message, opIndex, elementId: el.id });
          return;
        }
        // Un code absent, provisoire (« ~3 ») ou déjà pris est remplacé par le prochain code libre.
        if (!el.code || el.code.startsWith(PROVISIONAL_CODE_PREFIX) || codes.has(el.code)) {
          (el as { code: string }).code = nextAppCode(el, codes);
        }
        el.meta = { createdInVersion: newVersion, updatedInVersion: newVersion };
        if (!parse(el, opIndex)) return;
        codes.add(el.code);
        elements[el.id] = el;
        return;
      }
      case 'update': {
        const before = elements[op.id];
        if (!before) return unknownElement(op.id, opIndex);
        const touched = [...Object.keys(op.set), ...(op.unset ?? [])];
        const bad = touched.filter((k) => IMMUTABLE.has(k));
        if (bad.length > 0) {
          err({
            code: 'IMMUTABLE_FIELD',
            message: `Champ non modifiable par update : ${bad.join(', ')}`,
            opIndex,
            elementId: op.id,
            path: bad.join(','),
          });
          return;
        }
        const next = { ...(before as unknown as Obj) };
        for (const [k, v] of Object.entries(op.set)) next[k] = structuredClone(v);
        for (const k of op.unset ?? []) delete next[k];
        const changed = touched.filter((k) => !deepEqual((before as unknown as Obj)[k], next[k]));
        if (changed.length === 0) return;
        const nextEl = next as unknown as AppElement;
        if (typeof next.code === 'string' && next.code !== before.code && codes.has(next.code)) {
          err({
            code: 'DUPLICATE_CODE',
            message: `Code déjà utilisé : ${next.code}`,
            opIndex,
            elementId: op.id,
          });
          return;
        }
        if (before.status.value === 'validated' && changed.some((k) => !NON_CONTENT.has(k))) {
          const t = transitionStatus(
            before.status,
            'confirmed',
            ctxFor('system', { version: newVersion }),
          );
          if (t.ok && !t.rejected) nextEl.status = t.status;
        }
        nextEl.meta = { ...before.meta, updatedInVersion: newVersion };
        if (!parse(nextEl, opIndex)) return;
        if (nextEl.code !== before.code) {
          codes.delete(before.code);
          codes.add(nextEl.code);
        }
        elements[op.id] = nextEl;
        return;
      }
      case 'remove': {
        const before = elements[op.id];
        if (!before) return unknownElement(op.id, opIndex);
        codes.delete(before.code);
        delete elements[op.id];
        removedIds.add(op.id);
        return;
      }
      case 'set_status': {
        const before = elements[op.id];
        if (!before) return unknownElement(op.id, opIndex);
        const t = transitionStatus(
          before.status,
          op.status,
          ctxFor(options.actor ?? 'consultant', {
            version: newVersion,
            ...(op.correction !== undefined ? { correction: { previous: op.correction } } : {}),
          }),
        );
        if (!t.ok) {
          err({ code: 'FORBIDDEN_TRANSITION', message: t.message, opIndex, elementId: op.id });
          return;
        }
        if (t.rejected) return;
        const nextEl = {
          ...before,
          status: t.status,
          meta: { ...before.meta, updatedInVersion: newVersion },
        } as AppElement;
        if (!parse(nextEl, opIndex)) return;
        elements[op.id] = nextEl;
        return;
      }
      case 'reject_hypothesis': {
        const before = elements[op.id];
        if (!before) return unknownElement(op.id, opIndex);
        if (before.status.value !== 'hypothesis') {
          err({
            code: 'NOT_A_HYPOTHESIS',
            message: `Seule une hypothèse peut être rejetée : ${op.id} est ${before.status.value}`,
            opIndex,
            elementId: op.id,
          });
          return;
        }
        const t = transitionStatus(
          before.status,
          'rejected',
          ctxFor(options.actor ?? 'consultant'),
        );
        if (!t.ok) {
          err({ code: 'FORBIDDEN_TRANSITION', message: t.message, opIndex, elementId: op.id });
          return;
        }
        rejected.push({
          element: before,
          by: options.userId ?? 'unknown',
          at,
          ...(op.reason !== undefined ? { reason: op.reason } : {}),
        });
        codes.delete(before.code);
        delete elements[op.id];
        removedIds.add(op.id);
        return;
      }
      case 'set_to_be_version': {
        toBeVersion = op.version;
        return;
      }
    }
  });

  // 3. Intégrité référentielle : seules les références nouvellement cassées comptent.
  const baseBroken = new Set<string>();
  for (const el of Object.values(model.elements)) {
    for (const r of collectAppRefs(el)) {
      if (!(r.targetId in model.elements)) baseBroken.add(`${el.id}|${r.path}|${r.targetId}`);
    }
  }
  for (const el of Object.values(elements)) {
    for (const r of collectAppRefs(el)) {
      if (r.targetId in elements || baseBroken.has(`${el.id}|${r.path}|${r.targetId}`)) continue;
      const wasRemoved = removedIds.has(r.targetId);
      err({
        code: wasRemoved ? 'REFERENCED_ELEMENT' : 'UNKNOWN_REFERENCE',
        message: wasRemoved
          ? `${r.targetId} ne peut pas être retiré : « ${el.label} » (${r.path}) le référence encore`
          : `Référence inconnue : ${r.targetId} (${el.label}, ${r.path})`,
        elementId: el.id,
        path: r.path,
        targetId: r.targetId,
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const next: AppModel = {
    ...model,
    version: newVersion,
    toBeVersion,
    elements,
    rejectedHypotheses: rejected,
  };
  const diff = diffAppModel(model, next);
  const before = new Set(
    checkAppCoherence(model).map((i) => `${i.code}|${i.elementId}|${i.path ?? ''}`),
  );
  const warnings = checkAppCoherence(next).filter(
    (i) => !before.has(`${i.code}|${i.elementId}|${i.path ?? ''}`),
  );
  return { ok: true, model: next, diff, warnings };
}
