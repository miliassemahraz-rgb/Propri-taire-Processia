import { deepEqual } from '../../ops/diff.js';
import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import { diffAppModel, type AppModelDiff } from './diff.js';

/**
 * Retour arrière (CLAUDE.md : « un retour arrière crée une nouvelle version ») : le contenu de
 * `target` devient la version `head.version + 1`. Un élément validé dont le contenu change
 * redevient `confirmed` avec `changedAfterValidation` ; les hypothèses déjà rejetées restent
 * archivées pour ne pas être reproposées. Fonction pure.
 */
export function buildAppRollback(
  head: AppModel,
  target: AppModel,
  options: { at: string },
): { model: AppModel; diff: AppModelDiff } {
  const version = head.version + 1;
  const elements: Record<string, AppElement> = {};
  for (const [id, el] of Object.entries(target.elements)) {
    const current = head.elements[id];
    const same = current !== undefined && deepEqual(withoutMeta(current), withoutMeta(el));
    if (same) {
      elements[id] = structuredClone(current);
      continue;
    }
    const restored = structuredClone(el);
    restored.meta = { ...restored.meta, updatedInVersion: version };
    if (restored.status.value === 'validated') {
      restored.status = {
        ...restored.status,
        value: 'confirmed',
        changedAfterValidation: { version, at: options.at },
      };
    }
    elements[id] = restored;
  }
  const model: AppModel = {
    ...target,
    version,
    elements,
    rejectedHypotheses: head.rejectedHypotheses,
  };
  return { model, diff: diffAppModel(head, model) };
}

function withoutMeta(el: AppElement): unknown {
  const { meta: _meta, ...rest } = el;
  return rest;
}
